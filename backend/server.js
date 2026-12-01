const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
require('dotenv').config();

const app = express();

app.use(express.json({ limit: '10mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, '../')));

// Clean URLs Logic
app.use((req, res, next) => {
  if (req.path.endsWith('.html')) {
    return res.redirect(301, req.path.slice(0, -5));
  }
  next();
});
app.use((req, res, next) => {
  if (!req.path.includes('.') && !req.path.startsWith('/api')) {
    const page = req.path === '/' ? 'index' : req.path.substring(1);
    return res.sendFile(path.join(__dirname, '../', `${page}.html`), (err) => { if (err) next(); });
  }
  next();
});

// ==========================================
// FIREBASE ADMIN INITIALIZATION
// ==========================================
try {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  initializeApp({
    credential: cert(serviceAccount)
  });
  console.log('✅ Firebase Admin Initialized');
} catch (error) {
  console.error('❌ Firebase Admin Initialization Error:', error.message);
}

const MONGO_URI = process.env.MONGO_URI || "mongodb+srv://sabrinamomotaz404_db_user:Vx23iiVpHeD8Vuh3@campusfindcluster.euliyl8.mongodb.net/campus_lost_found?retryWrites=true&w=majority";
const HF_API_TOKEN = process.env.HF_TOKEN || "YOUR_HF_API_TOKEN_HERE"; 

mongoose.connect(MONGO_URI)
  .then(() => console.log('✅ MongoDB Connected'))
  .catch(err => console.error('❌ MongoDB Error:', err));

const User = require('./models/user');
const Item = require('./models/item');

// ==========================================
// EMAIL HELPER (Brevo)
// ==========================================
async function sendEmail(to, subject, html) {
  const BREVO_API_KEY = process.env.BREVO_API_KEY;
  const SENDER_EMAIL = process.env.EMAIL_USER;

  if (!BREVO_API_KEY || !SENDER_EMAIL) {
    console.log(`[EMAIL SIMULATION] To: ${to} | Subject: ${subject}`);
    return;
  }

  try {
    await axios.post('https://api.brevo.com/v3/smtp/email', {
      sender: { name: "CampusFind", email: SENDER_EMAIL },
      to: [{ email: to }],
      subject: subject,
      htmlContent: html
    }, {
      headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json' }
    });
    console.log(`✅ Email sent to ${to} via Brevo`);
  } catch (error) {
    console.error("❌ Brevo email error:", error.response ? error.response.data : error.message);
  }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// --- AI MATCHING ---
async function getAIMatchPercentage(item1, item2) {
  try {
    const text1 = `${item1.title}. ${item1.category}. ${item1.color}. ${item1.description}`;
    const text2 = `${item2.title}. ${item2.category}. ${item2.color}. ${item2.description}`;
    const response = await axios.post("https://api-inference.huggingface.co/models/sentence-transformers/all-MiniLM-L6-v2", 
      { inputs: { source_sentence: text1, sentences: [text2] } }, 
      { headers: { "Authorization": `Bearer ${HF_API_TOKEN}`, "Content-Type": "application/json" } });
    return Math.round(response.data[0] * 100);
  } catch (e) { return 50; }
}

// ==========================================
// AUTHENTICATION ROUTES
// ==========================================

app.post('/api/auth/register', async (req, res) => {
  try {
    const { firebaseUid, name, studentId, email } = req.body;
    
    if (await User.findOne({ studentId })) return res.status(400).json({ message: "Student ID already exists" });
    if (await User.findOne({ email })) return res.status(400).json({ message: "Email already registered." });

    // Generate Firebase Verification Link
    const verificationLink = await getAuth().generateEmailVerificationLink(email, {
      url: 'https://campusfind-xm6z.onrender.com/verified', // Redirect here after clicking!
    });

    const newUser = new User({ name, studentId, email, firebaseUid: firebaseUid, role: 'student' });
    await newUser.save();

    // Send Email via Brevo
    sendEmail(email, "Verify your CampusFind email! 📧", `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 10px;">
        <h2 style="color: #2563eb;">Welcome to CampusFind, ${name}!</h2>
        <p>Your account has been created. Please verify your email address to start using the app.</p>
        <a href="${verificationLink}" style="display: inline-block; padding: 12px 24px; background: #2563eb; color: white; text-decoration: none; border-radius: 5px; font-weight: bold; margin: 20px 0;">Verify Email Address</a>
      </div>
    `);

    res.status(201).json({ message: "User registered successfully." });
  } catch (err) { 
    console.error("Firebase Register Error:", err);
    res.status(500).json({ message: "Failed to register user" }); 
  }
});

// Verify Login from Frontend (Receives ID Token)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { idToken } = req.body;
    const decodedToken = await getAuth().verifyIdToken(idToken);
    
    const user = await User.findOne({ firebaseUid: decodedToken.uid });
    if (!user) return res.status(404).json({ message: "User not found in database." });

    res.json({ studentId: user.studentId, name: user.name, email: user.email, role: user.role });
  } catch (err) { 
    res.status(401).json({ message: "Invalid token" }); 
  }
});

// ==========================================
// ITEMS ROUTES
// ==========================================
app.post('/api/items', upload.single('photo'), async (req, res) => {
  try {
    const { type, title, category, color, building, floor, room, date, description, reportedBy } = req.body;
    const newItem = new Item({ type, title, category, color, building, floor, room, date, description, reportedBy, status: 'open' });
    await newItem.save();
    const matchCount = await Item.countDocuments({ type: type === 'lost' ? 'found' : 'lost', category, status: 'open' });
    res.status(201).json({ message: "Item reported", matchedFound: matchCount, item: newItem });
  } catch (err) { res.status(500).json({ message: "Failed" }); }
});

app.get('/api/items', async (req, res) => {
  try { res.json(await Item.find({ status: 'open' }).select('-photo')); } catch (err) { res.status(500).json({ message: "Error" }); }
});

app.get('/api/items/my-items/:studentId', async (req, res) => {
  try { res.json(await Item.find({ reportedBy: req.params.studentId }).select('-photo').sort({ createdAt: -1 })); } catch (err) { res.status(500).json({ message: "Error" }); }
});

app.get('/api/items/my-claims/:studentId', async (req, res) => {
  try { res.json(await Item.find({ claimRequestedBy: req.params.studentId }).select('-photo').sort({ createdAt: -1 })); } catch (err) { res.status(500).json({ message: "Error" }); }
});

app.get('/api/items/matches/:studentId', async (req, res) => {
  try {
    const myItems = await Item.find({ reportedBy: req.params.studentId, status: 'open' });
    let matches = [];
    for (const myItem of myItems) {
      const oppositeType = myItem.type === 'lost' ? 'found' : 'lost';
      const potentialMatches = await Item.find({ type: oppositeType, category: myItem.category, reportedBy: { $ne: req.params.studentId }, status: 'open' }).select('-photo');
      for (const otherItem of potentialMatches) {
        const score = await getAIMatchPercentage(myItem, otherItem);
        if (score > 30) { 
           matches.push({
            ...otherItem.toObject(), matchPercentage: score, isMatchFor: myItem.title, matchMyId: myItem._id,
            photoItemId: myItem.type === 'found' ? myItem._id : otherItem._id, photoHasPhoto: myItem.type === 'found' ? myItem.hasPhoto : otherItem.hasPhoto,
            matchApproved: myItem.type === 'found' ? myItem.matchApproved : otherItem.matchApproved,
            iAmFoundReporter: myItem.type === 'found', foundItemId: myItem.type === 'found' ? myItem._id : otherItem._id
          });
        }
      }
    }
    matches.sort((a, b) => b.matchPercentage - a.matchPercentage);
    res.json(Array.from(new Map(matches.map(m => [m._id.toString(), m])).values()));
  } catch (err) { res.status(500).json({ message: "Error" }); }
});

// ... (Rest of your items and admin routes remain the same) ...
app.delete('/api/items/:id', async (req, res) => { try { const item = await Item.findById(req.params.id); if (!item || item.reportedBy !== req.body.studentId) return res.status(403).json({ message: "Unauthorized" }); await Item.findByIdAndDelete(req.params.id); res.json({ message: "Deleted" }); } catch (err) { res.status(500).json({ message: "Error" }); } });
app.put('/api/items/:id/claim', async (req, res) => { try { const { requester } = req.body; const item = await Item.findById(req.params.id); if (!item || item.reportedBy === requester) return res.status(400).json({ message: "Invalid request" }); item.status = 'pending'; item.claimRequestedBy = requester; await item.save(); const reporter = await User.findOne({ studentId: item.reportedBy }); const claimer = await User.findOne({ studentId: requester }); if (reporter && reporter.email) { sendEmail(reporter.email, "Someone claimed your item!", `<p><b>${claimer.name} (${requester})</b> has claimed your item: <b>${item.title}</b>.</p><a href="https://campusfind-xm6z.onrender.com/dashboard">Go to Dashboard</a>`); } res.json({ message: "Claim requested successfully", item }); } catch (err) { res.status(500).json({ message: "Failed" }); } });
app.put('/api/items/:id/approve', async (req, res) => { try { const { studentId } = req.body; const item = await Item.findById(req.params.id); if (!item || item.reportedBy !== studentId) return res.status(403).json({ message: "Unauthorized" }); item.status = 'claimed'; await item.save(); const claimer = await User.findOne({ studentId: item.claimRequestedBy }); if (claimer && claimer.email) { sendEmail(claimer.email, "Your claim was approved! 🎉", `<p>The reporter has approved your claim for: <b>${item.title}</b>.</p>`); } res.json({ message: "Approved", item }); } catch (err) { res.status(500).json({ message: "Failed" }); } });
app.put('/api/items/:id/reject', async (req, res) => { try { const { studentId } = req.body; const item = await Item.findById(req.params.id); if (!item || item.reportedBy !== studentId) return res.status(403).json({ message: "Unauthorized" }); item.status = 'open'; item.claimRequestedBy = null; await item.save(); res.json({ message: "Rejected", item }); } catch (err) { res.status(500).json({ message: "Failed" }); } });
app.put('/api/items/:id/confirm-match', async (req, res) => { try { const item = await Item.findById(req.params.id); if (!item || item.type !== 'found' || item.reportedBy !== req.body.studentId) return res.status(403).json({ message: "Unauthorized" }); item.matchApproved = true; await item.save(); res.json({ message: "Confirmed", item }); } catch (err) { res.status(500).json({ message: "Failed" }); } });
app.get('/api/items/:id/photo', async (req, res) => { try { const item = await Item.findById(req.params.id).select('+photo +photoType'); if (!item || !item.hasPhoto) return res.status(404).json({ message: "No photo" }); const isReporter = item.reportedBy === req.query.requester; const isApproved = item.matchApproved && (item.claimRequestedBy === req.query.requester || await Item.findOne({ type: 'lost', reportedBy: req.query.requester, category: item.category })); if (!isReporter && !isApproved) return res.status(403).json({ message: "Denied" }); res.set('Content-Type', item.photoType); res.send(item.photo); } catch (err) { res.status(500).json({ message: "Error" }); } });

app.get('/api/admin/users', async (req, res) => { try { res.json(await User.find().select('-password')); } catch (err) { res.status(500).json({ message: "Error" }); } });
app.get('/api/admin/items', async (req, res) => { try { res.json(await Item.find().select('-photo').sort({ createdAt: -1 })); } catch (err) { res.status(500).json({ message: "Error" }); } });
app.delete('/api/admin/items/:id', async (req, res) => { try { await Item.findByIdAndDelete(req.params.id); res.json({ message: "Deleted" }); } catch (err) { res.status(500).json({ message: "Error" }); } });

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => { console.log(`🚀 Server running on port ${PORT}`); });