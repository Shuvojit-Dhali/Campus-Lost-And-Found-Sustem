
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const path = require('path');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

require('dotenv').config();

const app = express();

app.use(express.json({ limit: '10mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, '../')));

const User = require('./models/user');
const Item = require('./models/item');

// ==========================================
// DATABASE AND FIREBASE CONNECTION
// ==========================================

if (!process.env.MONGO_URI) {
  throw new Error('MONGO_URI is missing');
}

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  throw new Error('FIREBASE_SERVICE_ACCOUNT is missing');
}

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

if (!getApps().length) {
  initializeApp({
    credential: cert(serviceAccount)
  });
}

const firebaseAuth = getAuth();

mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('MongoDB Connected'))
  .catch(err => {
    console.error('MongoDB Error:', err.message);
    process.exit(1);
  });

// ==========================================
// PAGE ROUTING
// ==========================================

app.use((req, res, next) => {
  if (req.path.endsWith('.html')) {
    return res.redirect(301, req.path.slice(0, -5));
  }
  next();
});

app.use((req, res, next) => {
  if (!req.path.includes('.') && !req.path.startsWith('/api')) {
    const page = req.path === '/' ? 'index' : req.path.substring(1);

    return res.sendFile(
      path.join(__dirname, '../', `${page}.html`),
      err => {
        if (err) next();
      }
    );
  }
  next();
});

// ==========================================
// EMAIL CONFIGURATION
// ==========================================

const HF_API_TOKEN = process.env.HF_TOKEN || '';

async function sendEmail(to, subject, html) {
  const BREVO_API_KEY = process.env.BREVO_API_KEY;
  const SENDER_EMAIL = process.env.EMAIL_USER;

  if (!BREVO_API_KEY || !SENDER_EMAIL) {
    console.log('Email service is not configured.');
    return;
  }

  try {
    await axios.post(
      'https://api.brevo.com/v3/smtp/email',
      {
        sender: {
          name: 'CampusFind',
          email: SENDER_EMAIL
        },
        to: [{ email: to }],
        subject,
        htmlContent: html
      },
      {
        headers: {
          'api-key': BREVO_API_KEY,
          'Content-Type': 'application/json'
        }
      }
    );
  } catch (error) {
    console.error('Email error:', error.message);
  }
}

// ==========================================
// FILE UPLOAD
// ==========================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  }
});

// ==========================================
// FIREBASE TOKEN VERIFICATION
// ==========================================

async function verifyFirebaseToken(idToken) {
  if (!idToken) {
    throw new Error('Firebase token is missing');
  }

  return await firebaseAuth.verifyIdToken(idToken);
}

// ==========================================
// AUTHENTICATION MIDDLEWARE
// ==========================================

async function requireAuth(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';

    if (!authorization.startsWith('Bearer ')) {
      return res.status(401).json({
        message: 'Authentication required'
      });
    }

    const idToken = authorization.substring(7);
    const decodedToken = await verifyFirebaseToken(idToken);

    const firebaseUser = await firebaseAuth.getUser(decodedToken.uid);

    if (!firebaseUser.emailVerified) {
      return res.status(403).json({
        message: 'Please verify your email before continuing.'
      });
    }

    // Get the actual user and role from MongoDB.
    const user = await User.findOne({
      firebaseUid: decodedToken.uid
    });

    if (!user) {
      return res.status(401).json({
        message: 'User profile not found'
      });
    }

    req.user = user;
    req.firebaseUser = decodedToken;

    next();

  } catch (error) {
    console.error('Authentication middleware:', error.message);

    return res.status(401).json({
      message: 'Invalid or expired login session'
    });
  }
}

// ==========================================
// ADMIN AUTHORIZATION
// ==========================================

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({
      message: 'Administrator access denied'
    });
  }

  next();
}

// ==========================================
// AUTHENTICATION ROUTES
// ==========================================

// Check student ID before Firebase login.
app.post('/api/auth/lookup-student', async (req, res) => {
  try {
    const studentId = String(req.body.studentId || '').trim();

    if (!studentId) {
      return res.status(400).json({
        message: 'Student ID is required'
      });
    }

    const user = await User.findOne({ studentId });

    if (!user) {
      return res.status(404).json({
        message: 'Student ID not found'
      });
    }

    res.json({
      email: user.email
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: 'Unable to find student'
    });
  }
});

// Register user.
app.post('/api/auth/register', async (req, res) => {
  try {
    const {
      idToken,
      name,
      studentId
    } = req.body;

    if (!idToken || !name || !studentId) {
      return res.status(400).json({
        message: 'All fields are required'
      });
    }

    const decodedToken = await verifyFirebaseToken(idToken);

    if (!decodedToken.email) {
      return res.status(400).json({
        message: 'Firebase email is missing'
      });
    }

    const email = decodedToken.email.toLowerCase();

    if (await User.findOne({ studentId })) {
      return res.status(409).json({
        message: 'Student ID already exists'
      });
    }

    if (await User.findOne({ email })) {
      return res.status(409).json({
        message: 'Email already registered'
      });
    }

    if (await User.findOne({ firebaseUid: decodedToken.uid })) {
      return res.status(409).json({
        message: 'Account already registered'
      });
    }

    const newUser = new User({
      name: name.trim(),
      studentId: studentId.trim(),
      email,
      firebaseUid: decodedToken.uid,
      role: 'student'
    });

    await newUser.save();

    res.status(201).json({
      message: 'Account registered successfully. Verify your email before login.'
    });

  } catch (error) {
    console.error('Registration error:', error);

    if (error.code === 11000) {
      return res.status(409).json({
        message: 'Email or Student ID already exists'
      });
    }

    res.status(500).json({
      message: 'Failed to register user'
    });
  }
});

// Login using Firebase ID token.
app.post('/api/auth/login', async (req, res) => {
  try {
    const { idToken } = req.body;

    const decodedToken = await verifyFirebaseToken(idToken);

    const firebaseUser = await firebaseAuth.getUser(decodedToken.uid);

    if (!firebaseUser.emailVerified) {
      return res.status(403).json({
        message: 'Please verify your email before logging in.'
      });
    }

    const user = await User.findOne({
      firebaseUid: decodedToken.uid
    });

    if (!user) {
      return res.status(404).json({
        message: 'User profile not found in MongoDB'
      });
    }

    res.json({
      message: 'Login successful',
      studentId: user.studentId,
      name: user.name,
      email: user.email,
      role: user.role
    });

  } catch (error) {
    console.error('Login error:', error.message);

    res.status(401).json({
      message: 'Authentication failed. Please login again.'
    });
  }
});

// Check the currently logged-in user.
// Used by admin.html to verify administrator access.
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({
    name: req.user.name,
    studentId: req.user.studentId,
    email: req.user.email,
    role: req.user.role
  });
});

// ==========================================
// AI MATCHING
// ==========================================

async function getAIMatchPercentage(item1, item2) {
  try {
    if (!HF_API_TOKEN) return 50;

    const text1 =
      `${item1.title}. ${item1.category}. ${item1.color}. ${item1.description}`;

    const text2 =
      `${item2.title}. ${item2.category}. ${item2.color}. ${item2.description}`;

    const response = await axios.post(
      'https://api-inference.huggingface.co/models/sentence-transformers/all-MiniLM-L6-v2',
      {
        inputs: {
          source_sentence: text1,
          sentences: [text2]
        }
      },
      {
        headers: {
          Authorization: `Bearer ${HF_API_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );

    return Math.round(response.data[0] * 100);

  } catch (error) {
    return 50;
  }
}

// ==========================================
// ITEMS
// ==========================================

app.post('/api/items', upload.single('photo'), async (req, res) => {
  try {
    const {
      type, title, category, color, building,
      floor, room, date, description, reportedBy
    } = req.body;

    const newItem = new Item({
      type,
      title,
      category,
      color,
      building,
      floor,
      room,
      date,
      description,
      reportedBy,
      status: 'open',
      hasPhoto: !!req.file,
      photo: req.file ? req.file.buffer : undefined,
      photoType: req.file ? req.file.mimetype : undefined
    });

    await newItem.save();

    const matchCount = await Item.countDocuments({
      type: type === 'lost' ? 'found' : 'lost',
      category,
      status: 'open'
    });

    res.status(201).json({
      message: 'Item reported',
      matchedFound: matchCount,
      item: newItem
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Failed' });
  }
});

app.get('/api/items', async (req, res) => {
  try {
    res.json(await Item.find({ status: 'open' }).select('-photo'));
  } catch (error) {
    res.status(500).json({ message: 'Error' });
  }
});

app.get('/api/items/my-items/:studentId', async (req, res) => {
  try {
    res.json(
      await Item.find({
        reportedBy: req.params.studentId
      }).select('-photo').sort({ createdAt: -1 })
    );
  } catch (error) {
    res.status(500).json({ message: 'Error' });
  }
});

app.get('/api/items/my-claims/:studentId', async (req, res) => {
  try {
    res.json(
      await Item.find({
        claimRequestedBy: req.params.studentId
      }).select('-photo').sort({ createdAt: -1 })
    );
  } catch (error) {
    res.status(500).json({ message: 'Error' });
  }
});

app.get('/api/items/matches/:studentId', async (req, res) => {
  try {
    const studentId = req.params.studentId;

    const myItems = await Item.find({
      reportedBy: studentId,
      status: 'open'
    }).select('-photo');

    const matchesByPair = new Map();

    for (const myItem of myItems) {
      const oppositeType = myItem.type === 'lost' ? 'found' : 'lost';

      const potentialMatches = await Item.find({
        type: oppositeType,
        category: myItem.category,
        reportedBy: { $ne: studentId },
        status: 'open'
      }).select('-photo');

      for (const otherItem of potentialMatches) {
        const score = await getAIMatchPercentage(myItem, otherItem);

        if (score <= 30) continue;

        const foundItem = myItem.type === 'found' ? myItem : otherItem;
        const lostItem = myItem.type === 'lost' ? myItem : otherItem;
        const iAmFoundReporter = myItem.type === 'found';
        const matchApproved = !!foundItem.matchApproved;

        const match = {
          ...otherItem.toObject(),
          matchPercentage: score,
          isMatchFor: myItem.title,
          matchMyId: myItem._id,
          photoItemId: otherItem._id,
          photoHasPhoto: !!otherItem.hasPhoto,
          matchApproved,
          iAmFoundReporter,
          foundItemId: foundItem._id,
          foundItemTitle: foundItem.title,
          lostItemId: lostItem._id,
          lostItemTitle: lostItem.title,
          otherItemType: otherItem.type
        };

        const pairKey =
          `${foundItem._id.toString()}_${lostItem._id.toString()}`;

        const existing = matchesByPair.get(pairKey);

        if (!existing || score > existing.matchPercentage) {
          matchesByPair.set(pairKey, match);
        }
      }
    }

    const matches = Array.from(matchesByPair.values())
      .sort((a, b) => b.matchPercentage - a.matchPercentage);

    res.json(matches);

  } catch (error) {
    console.error('AI match error:', error);
    res.status(500).json({
      message: 'Could not load AI matches'
    });
  }
});

app.delete('/api/items/:id', async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);

    if (!item || item.reportedBy !== req.body.studentId) {
      return res.status(403).json({
        message: 'Unauthorized'
      });
    }

    await Item.findByIdAndDelete(req.params.id);

    res.json({ message: 'Deleted' });

  } catch (error) {
    res.status(500).json({ message: 'Error' });
  }
});

app.put('/api/items/:id/claim', async (req, res) => {
  try {
    const { requester } = req.body;

    const item = await Item.findById(req.params.id);

    if (!item || item.reportedBy === requester) {
      return res.status(400).json({
        message: 'Invalid request'
      });
    }

    item.status = 'pending';
    item.claimRequestedBy = requester;

    await item.save();

    const reporter = await User.findOne({
      studentId: item.reportedBy
    });

    const claimer = await User.findOne({
      studentId: requester
    });

    if (reporter && reporter.email) {
      sendEmail(
        reporter.email,
        'Someone claimed your item!',
        `<p>${claimer ? claimer.name : requester} has claimed your item: ${item.title}.</p>
        <a href="https://campusfind-xm6z.onrender.com/dashboard">Go to Dashboard</a>`
      );
    }

    res.json({
      message: 'Claim requested successfully',
      item
    });

  } catch (error) {
    res.status(500).json({ message: 'Failed' });
  }
});

app.put('/api/items/:id/approve', async (req, res) => {
  try {
    const { studentId } = req.body;

    const item = await Item.findById(req.params.id);

    if (!item || item.reportedBy !== studentId) {
      return res.status(403).json({
        message: 'Unauthorized'
      });
    }

    item.status = 'claimed';
    await item.save();

    const claimer = await User.findOne({
      studentId: item.claimRequestedBy
    });

    if (claimer) {
      sendEmail(
        claimer.email,
        'Your claim was approved!',
        `<p>Your claim for ${item.title} was approved.</p>`
      );
    }

    res.json({ message: 'Approved', item });

  } catch (error) {
    res.status(500).json({ message: 'Failed' });
  }
});

app.put('/api/items/:id/reject', async (req, res) => {
  try {
    const { studentId } = req.body;

    const item = await Item.findById(req.params.id);

    if (!item || item.reportedBy !== studentId) {
      return res.status(403).json({
        message: 'Unauthorized'
      });
    }

    item.status = 'open';
    item.claimRequestedBy = null;

    await item.save();

    res.json({ message: 'Rejected', item });

  } catch (error) {
    res.status(500).json({ message: 'Failed' });
  }
});

app.put('/api/items/:id/confirm-match', async (req, res) => {
  try {
    const item = await Item.findById(req.params.id);

    if (
      !item ||
      item.type !== 'found' ||
      item.reportedBy !== req.body.studentId
    ) {
      return res.status(403).json({
        message: 'Unauthorized'
      });
    }

    item.matchApproved = true;
    await item.save();

    res.json({ message: 'Confirmed', item });

  } catch (error) {
    res.status(500).json({ message: 'Failed' });
  }
});

app.get('/api/items/:id/photo', async (req, res) => {
  try {
    const item = await Item.findById(req.params.id)
      .select('+photo +photoType');

    if (!item || !item.hasPhoto) {
      return res.status(404).json({
        message: 'No photo'
      });
    }

    const requester = req.query.requester;

    if (!requester) {
      return res.status(401).json({
        message: 'Login required'
      });
    }

    const isReporter = item.reportedBy === requester;
    let isAllowedByMatch = false;

    if (!isReporter && item.type === 'lost') {
      const foundMatch = await Item.findOne({
        type: 'found',
        reportedBy: requester,
        category: item.category,
        status: { $in: ['open', 'pending', 'claimed', 'resolved'] }
      });

      isAllowedByMatch = !!foundMatch;
    }

    if (!isReporter && item.type === 'found') {
      const lostMatch = await Item.findOne({
        type: 'lost',
        reportedBy: requester,
        category: item.category,
        status: { $in: ['open', 'pending', 'claimed', 'resolved'] }
      });

      isAllowedByMatch = !!(item.matchApproved && lostMatch);
    }

    if (!isReporter && !isAllowedByMatch) {
      return res.status(403).json({
        message: 'Photo is private until the match is confirmed'
      });
    }

    res.set('Content-Type', item.photoType || 'application/octet-stream');
    res.send(item.photo);

  } catch (error) {
    console.error('Photo access error:', error);

    res.status(500).json({
      message: 'Could not load photo'
    });
  }
});

// ==========================================
// ADMIN ROUTES - PROTECTED
// ==========================================

// Get all registered users.
app.get(
  '/api/admin/users',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const users = await User.find()
        .select('-password -firebaseUid')
        .sort({ createdAt: -1 });

      res.json(users);

    } catch (error) {
      console.error('Admin users error:', error);

      res.status(500).json({
        message: 'Unable to load users'
      });
    }
  }
);

// Get all reported items.
app.get(
  '/api/admin/items',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      const items = await Item.find()
        .select('-photo')
        .sort({ createdAt: -1 });

      res.json(items);

    } catch (error) {
      console.error('Admin items error:', error);

      res.status(500).json({
        message: 'Unable to load items'
      });
    }
  }
);

// Delete an item.
app.delete(
  '/api/admin/items/:id',
  requireAuth,
  requireAdmin,
  async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({
          message: 'Invalid item ID'
        });
      }

      const item = await Item.findByIdAndDelete(req.params.id);

      if (!item) {
        return res.status(404).json({
          message: 'Item not found'
        });
      }

      res.json({
        message: 'Item deleted successfully'
      });

    } catch (error) {
      console.error('Admin delete error:', error);

      res.status(500).json({
        message: 'Unable to delete item'
      });
    }
  }
);

// ==========================================
// START SERVER
// ==========================================

const PORT = process.env.PORT || 5000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`CampusFind server running on port ${PORT}`);
});
