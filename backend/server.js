const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const path = require('path');
const { Resend } = require('resend'); // NEW: Email service
require('dotenv').config();

const app = express();
const resend = new Resend(process.env.RESEND_API_KEY || 're_placeholder_key'); 

app.use(express.json({ limit: '10mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, '../')));

// Clean URLs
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

const MONGO_URI = process.env.MONGO_URI || "mongodb+srv://sabrinamomotaz404_db_user:Vx23iiVpHeD8Vuh3@campusfindcluster.euliyl8.mongodb.net/campus_lost_found?retryWrites=true&w=majority";
const JWT_SECRET = process.env.JWT_SECRET || "campusfind_super_secret_key_2026_change_me";
const HF_API_TOKEN = process.env.HF_TOKEN || "YOUR_HF_API_TOKEN_HERE"; 

mongoose.connect(MONGO_URI).then(() => console.log('✅ MongoDB Connected')).catch(err => console.error(err));

const User = require('./models/user');
const Item = require('./models/item');

// --- EMAIL HELPER FUNCTION ---
async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) {
    console.log(`[EMAIL SIMULATION] To: ${to} | Subject: ${subject} | Body: ${html}`);
    return;
  }
  try {
    await resend.emails.send({
      from: 'CampusFind <onboarding@resend.dev>', // You must verify your domain on Resend to change this
      to: [to],
      subject: subject,
      html: html
    });
  } catch (error) {
    console.error("Email failed to send:", error);
  }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// --- AUTH ---
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, studentId, email, password } = req.body;
    
    // Check if ID or Email exists
    if (await User.findOne({ studentId })) return res.status(400).json({ message: "Student ID already exists" });
    if (await User.findOne({ email })) return res.status(400).json({ message: "Email already exists" });

    const salt = await bcrypt.genSalt(10);
    const newUser = new User({ name, studentId, email, password: await bcrypt.hash(password, salt), role: 'student' });
    await newUser.save();

    // Send Welcome Email
    sendEmail(email, "Welcome to CampusFind!", `
      <h2>Welcome, ${name}! 🎉</h2>
      <p>Your account has been successfully created with Student ID: <b>${studentId}</b>.</p>
      <p>You can now report lost items, find found items, and use our AI matching system.</p>
    `);

    res.status(201).json({ message: "User registered successfully" });
  } catch (err) { res.status(500).json({ message: "Failed to register user" }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { studentId, password } = req.body;
    // Allow login with Student ID or Email
    const user = await User.findOne({ $or: [{ studentId: studentId }, { email: studentId }] });
    
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(400).json({ message: "Invalid credentials" });
    }
    const token = jwt.sign({ userId: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, studentId: user.studentId, name: user.name, email: user.email, role: user.role });
  } catch (err) { res.status(500).json({ message: "Server error" }); }
});

// --- AI MATCHING & ITEMS (Same as before) ---
async function getAIMatchPercentage(item1, item2) {
  try {
    const text1 = `${item1.title}. ${item1.category}. ${item1.color}. ${item1.description}`;
    const text2 = `${item2.title}. ${item2.category}. ${item2.color}. ${item2.description}`;
    const response = await axios.post("https://api-inference.huggingface.co/models/sentence-transformers/all-MiniLM-L6-v2", 
      { inputs: { source_sentence: text1, sentences: [text2] } }, 
      { headers: { "Authorization": `Bearer ${HF_API_TOKEN}` } });
    return Math.round(response.data[0] * 100);
  } catch (e) { return 50; } // fallback
}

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

// --- CLAIMS & EMAILS ---
app.put('/api/items/:id/claim', async (req, res) => {
  try {
    const { requester } = req.body;
    const item = await Item.findById(req.params.id);
    if (!item || item.reportedBy === requester) return res.status(400).json({ message: "Invalid request" });
    
    item.status = 'pending';
    item.claimRequestedBy = requester;
    await item.save();

    // Send Email to the Reporter
    const reporter = await User.findOne({ studentId: item.reportedBy });
    const claimer = await User.findOne({ studentId: requester });
    if (reporter && reporter.email) {
      sendEmail(reporter.email, "Someone claimed your item!", `
        <h3>Claim Alert!</h3>
        <p><b>${claimer.name} (${requester})</b> has claimed your item: <b>${item.title}</b>.</p>
        <p>Log in to your dashboard to approve or reject this claim.</p>
      `);
    }
    res.json({ message: "Claim requested successfully", item });
  } catch (err) { res.status(500).json({ message: "Failed" }); }
});

app.put('/api/items/:id/approve', async (req, res) => {
  try {
    const { studentId } = req.body;
    const item = await Item.findById(req.params.id);
    if (!item || item.reportedBy !== studentId) return res.status(403).json({ message: "Unauthorized" });

    item.status = 'claimed';
    await item.save();

    // Send Email to the Claimer
    const claimer = await User.findOne({ studentId: item.claimRequestedBy });
    if (claimer && claimer.email) {
      sendEmail(claimer.email, "Your claim was approved! 🎉", `
        <h3>Good News!</h3>
        <p>The reporter has approved your claim for: <b>${item.title}</b>.</p>
        <p>Please coordinate with them to pick up your item.</p>
      `);
    }
    res.json({ message: "Approved", item });
  } catch (err) { res.status(500).json({ message: "Failed" }); }
});

// Admin & other routes remain the same...
app.get('/api/admin/users', async (req, res) => { try { res.json(await User.find().select('-password')); } catch (err) { res.status(500).json({ message: "Error" }); } });
app.get('/api/admin/items', async (req, res) => { try { res.json(await Item.find().select('-photo').sort({ createdAt: -1 })); } catch (err) { res.status(500).json({ message: "Error" }); } });
app.delete('/api/admin/items/:id', async (req, res) => { try { await Item.findByIdAndDelete(req.params.id); res.json({ message: "Deleted" }); } catch (err) { res.status(500).json({ message: "Error" }); } });

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', () => { console.log(`🚀 Server running on port ${PORT}`); });