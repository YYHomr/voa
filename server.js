// server.js
const express = require("express");
const bcrypt = require("bcryptjs");
const axios = require("axios");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const fs = require("fs");
require("dotenv").config();

// ====== Check API Key ======
if (!process.env.GROQ_API_KEY) {
  console.error("❌ Missing GROQ_API_KEY in .env");
}

// ====== Express Setup ======
const app = express();
app.use(cors());
app.use(express.json());
app.use(cookieParser(process.env.COOKIE_SECRET || "dev_secret"));
app.use(express.static("public")); // Serves index.html / free.html / pricing.html

// ====== JSON Storage ======
const USERS_FILE = "users.json";

function loadUsers() {
  if (!fs.existsSync(USERS_FILE)) return [];
  return JSON.parse(fs.readFileSync(USERS_FILE));
}

function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function createUser(email, password) {
  const users = loadUsers();
  if (users.find(u => u.email === email)) return false;
  const hash = bcrypt.hashSync(password, 10);
  users.push({ email, password: hash, plan: "free" });
  saveUsers(users);
  return true;
}

function authenticateUser(email, password) {
  const users = loadUsers();
  const u = users.find(u => u.email === email);
  if (!u) return null;
  if (!bcrypt.compareSync(password, u.password)) return null;
  return u;
}

function upgradeUser(email) {
  const users = loadUsers();
  const u = users.find(u => u.email === email);
  if (!u) return;
  u.plan = "pro";
  saveUsers(users);
}

function isPro(email) {
  const users = loadUsers();
  const u = users.find(u => u.email === email);
  return u?.plan === "pro";
}


// ====== Model Plans ======
const ALIAS = {
  "openai/gpt-oss-120b": "meta-llama/llama-3.1-70b-instruct", // PRO
  "openai/gpt-oss-20b":  "llama-3.1-8b-instant"               // FREE
};

const ALLOWED = {
  pro:  ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  free: ["openai/gpt-oss-20b"]
};

function pickModel(plan = "free", requested) {
  const allowed = ALLOWED[plan] || ALLOWED.free;
  if (requested && allowed.includes(requested)) return requested;
  return plan === "pro" ? "openai/gpt-oss-120b" : "openai/gpt-oss-20b";
}


// ====== Cookies (User State) ======
function readUser(req) {
  try { return req.signedCookies?.user ? JSON.parse(req.signedCookies.user) : null; }
  catch { return null; }
}
function setUser(res, user) {
  res.cookie("user", JSON.stringify(user), {
    httpOnly: true,
    sameSite: "lax",
    signed: true,
    maxAge: 1000 * 60 * 60 * 24 * 30 // 30 days
  });
}

// ====== Auth API ======
app.post("/api/auth/register", (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "email and password required" });

  const ok = createUser(email, password);
  if (!ok) return res.status(409).json({ error: "email exists" });

  setUser(res, { email, plan: "free" });
  res.json({ ok: true, email, plan: "free" });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  const u = authenticateUser(email, password);
  if (!u) return res.status(401).json({ error: "invalid email or password" });

  setUser(res, { email: u.email, plan: u.plan });
  res.json({ ok: true, email: u.email, plan: u.plan });
});


app.post("/api/auth/logout", (req, res) => {
  res.clearCookie("user");
  res.json({ ok: true });
});

// ====== Upgrade to PRO ======
app.post("/api/upgrade", (req, res) => {
  const u = readUser(req);
  if (!u) return res.status(401).json({ error: "login required" });

  saveUser(u.email);   // ✅ permanent
  u.plan = "pro";
  setUser(res, u);     // update cookie

  res.json({ ok: true, email: u.email, plan: "pro" });
});

// ====== Identify User ======
app.get("/api/me", (req, res) => {
  const u = readUser(req);
  if (!u) return res.json({ email: null, plan: "free" });
  if (isPro(u.email)) u.plan = "pro";
  res.json(u);
});

// ====== AI Request ======
app.post("/api/groq", async (req, res) => {
  try {
    const cookieUser = readUser(req);
    const plan = cookieUser?.plan || "free";

    const { model: requestedModel, messages } = req.body || {};
    if (!messages) return res.status(400).json({ error: "missing messages" });

    // Allowed plans
    const allowed = {
      pro:  ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
      free: ["openai/gpt-oss-20b"]
    };

    // Choose model based on plan
    const chosenModel =
      (requestedModel && allowed[plan].includes(requestedModel))
        ? requestedModel
        : (plan === "pro" ? "openai/gpt-oss-120b" : "openai/gpt-oss-20b");

    const r = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      { model: chosenModel, messages },
      {
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        timeout: 60000
      }
    );

    res.json(r.data);
  } catch (e) {
    console.error(e?.response?.data || e.message);
    res.status(500).json({ error: e.message || "AI request failed" });
  }
});


// ====== Routes ======
app.get("/", (req, res) => {
  const u = readUser(req);

  // إذا ما فيه مستخدم → يذهب لصفحة تسجيل الدخول
  if (!u) {
    return res.sendFile(__dirname + "/public/login.html");
  }

  // إذا المستخدم موجود وكان PRO → يعرض PRO
  if (isPro(u.email)) {
    return res.sendFile(__dirname + "/public/index.html");
  }

  // غير ذلك → Free
  return res.sendFile(__dirname + "/public/free.html");
});


// ====== Start Server ======
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`✅ Server running on port ${PORT}`));
