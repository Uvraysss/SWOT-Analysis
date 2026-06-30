// ──────────────────────────────────────────────────────────────────────────
// SWOT Workshop — Backend API
// Plain Node.js + Express. Stores data in a local JSON file so that every
// device hitting this server sees the SAME shared dataset (true cross-device
// sync, unlike the old artifact's per-session storage).
//
// Run:
//   cd backend
//   npm install
//   npm start
// Server listens on http://localhost:4000 by default (set PORT env var to change).
// ──────────────────────────────────────────────────────────────────────────

const express = require("express");
const cors = require("cors");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 4000;
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "swot-data.json");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

// ── Empty/default dataset shape ─────────────────────────────────────────────
function emptyData() {
  return { ifeItems: [], efeItems: [], votes: {}, history: [] };
}

// ── Tiny async write-queue (mutex) so concurrent requests never corrupt the
//    JSON file when two people click at the exact same moment. ──────────────
let writeQueue = Promise.resolve();
function withLock(fn) {
  const run = writeQueue.then(fn, fn);
  // swallow errors here so one failed write doesn't jam the whole queue,
  // the caller still receives the original rejection via `run`.
  writeQueue = run.catch(() => {});
  return run;
}

async function ensureStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(DATA_FILE);
  } catch {
    await fs.writeFile(DATA_FILE, JSON.stringify(emptyData(), null, 2), "utf8");
  }
}

async function readData() {
  const raw = await fs.readFile(DATA_FILE, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    return emptyData();
  }
}

async function writeData(data) {
  await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), "utf8");
  return data;
}

function uid() {
  return crypto.randomBytes(6).toString("hex") + "_" + Date.now().toString(36);
}

function pushHistory(data, action, detail) {
  data.history = [{ ts: Date.now(), action, detail }, ...data.history].slice(0, 500);
}

// ── Routes ───────────────────────────────────────────────────────────────────

// Health check
app.get("/api/health", (req, res) => res.json({ ok: true, time: Date.now() }));

// Get full dataset — the frontend polls this every few seconds
app.get("/api/data", async (req, res) => {
  try {
    const data = await readData();
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "ไม่สามารถโหลดข้อมูลได้" });
  }
});

// Add a new IFE/EFE item
// body: { side: "ife"|"efe", catKey, text, factor }
app.post("/api/items", async (req, res) => {
  const { side, catKey, text, factor } = req.body || {};
  if (side !== "ife" && side !== "efe") return res.status(400).json({ error: "side ต้องเป็น ife หรือ efe" });
  if (!text || !String(text).trim()) return res.status(400).json({ error: "ข้อความห้ามว่าง" });

  try {
    const result = await withLock(async () => {
      const data = await readData();
      const item = {
        id: uid(),
        side,
        catKey,
        text: String(text).trim(),
        factor: factor || "",
        createdAt: Date.now(),
      };
      if (side === "ife") data.ifeItems.push(item);
      else data.efeItems.push(item);
      pushHistory(data, "เพิ่มปัจจัย", `[${catKey}] ${item.text}`);
      await writeData(data);
      return { data, item };
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "บันทึกไม่สำเร็จ" });
  }
});

// Delete an item
app.delete("/api/items/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const data = await withLock(async () => {
      const d = await readData();
      let removedText = "";
      const filterOut = (arr) =>
        arr.filter((i) => {
          if (i.id === id) {
            removedText = i.text;
            return false;
          }
          return true;
        });
      d.ifeItems = filterOut(d.ifeItems);
      d.efeItems = filterOut(d.efeItems);
      delete d.votes[id];
      if (removedText) pushHistory(d, "ลบปัจจัย", removedText);
      await writeData(d);
      return d;
    });
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "ลบไม่สำเร็จ" });
  }
});

// Submit votes for one voter across many items
// body: { name, ratings: { [itemId]: { rating, rawWeight } } }
app.post("/api/votes", async (req, res) => {
  const { name, ratings } = req.body || {};
  const trimmed = (name || "").trim();
  if (!trimmed) return res.status(400).json({ error: "กรุณาระบุชื่อผู้โหวต" });
  if (!ratings || typeof ratings !== "object" || !Object.keys(ratings).length) {
    return res.status(400).json({ error: "ไม่มีคะแนนให้บันทึก" });
  }

  try {
    const data = await withLock(async () => {
      const d = await readData();
      Object.entries(ratings).forEach(([itemId, v]) => {
        const prev = (d.votes[itemId] || []).filter((x) => x.name !== trimmed);
        d.votes[itemId] = [
          ...prev,
          {
            name: trimmed,
            rating: Number(v.rating) || 3,
            rawWeight: Number(v.rawWeight) || 5,
            ts: Date.now(),
          },
        ];
      });
      pushHistory(d, "โหวตคะแนน", `${trimmed} โหวต ${Object.keys(ratings).length} ปัจจัย`);
      await writeData(d);
      return d;
    });
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "บันทึกคะแนนไม่สำเร็จ" });
  }
});

// Reset everything
app.post("/api/reset", async (req, res) => {
  try {
    const data = await withLock(async () => {
      const fresh = emptyData();
      await writeData(fresh);
      return fresh;
    });
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "ล้างข้อมูลไม่สำเร็จ" });
  }
});

// Export everything as CSV (UTF-8 BOM for Thai Excel compatibility)
app.get("/api/export.csv", async (req, res) => {
  try {
    const data = await readData();
    const csv = buildExportCSV(data);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="SWOT_Workshop_Export_${new Date().toISOString().slice(0, 10)}.csv"`
    );
    res.send(csv);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Export ไม่สำเร็จ" });
  }
});

// ── CSV helpers (mirrors the original frontend export logic) ────────────────
const IFE_CATS = [
  { key: "strength", label: "จุดแข็ง" },
  { key: "weakness", label: "จุดอ่อน" },
];
const EFE_CATS = [
  { key: "opportunity", label: "โอกาส" },
  { key: "threat", label: "อุปสรรค" },
];

function csvEscape(val) {
  const s = String(val ?? "");
  if (s.includes(",") || s.includes("\n") || s.includes('"')) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function fmt2(v) {
  return Number(v || 0).toFixed(2);
}
function aggregate(items, votes) {
  if (!items.length) return [];
  const voterNames = [...new Set(items.flatMap((i) => (votes[i.id] || []).map((v) => v.name)))];
  const normMap = {};
  items.forEach((i) => (normMap[i.id] = []));
  voterNames.forEach((name) => {
    const vv = items.map((i) => ({ id: i.id, v: (votes[i.id] || []).find((v) => v.name === name) })).filter((x) => x.v);
    const sum = vv.reduce((s, x) => s + x.v.rawWeight, 0);
    vv.forEach((x) => normMap[x.id].push(sum > 0 ? x.v.rawWeight / sum : 0));
  });
  return items.map((item) => {
    const vs = votes[item.id] || [];
    const avgRating = vs.length ? vs.reduce((s, v) => s + v.rating, 0) / vs.length : 0;
    const nws = normMap[item.id] || [];
    const avgNormW = nws.length ? nws.reduce((s, w) => s + w, 0) / nws.length : 0;
    return { ...item, avgRating, avgNormW, weighted: avgNormW * avgRating, voteCount: vs.length };
  });
}
function mTotal(items) {
  return items.reduce((s, i) => s + (i.weighted || 0), 0);
}
function interp(score) {
  const I = [
    { min: 4.0, label: "ดีเยี่ยม" },
    { min: 3.0, label: "ดีกว่าค่าเฉลี่ย" },
    { min: 2.5, label: "ค่าเฉลี่ย" },
    { min: 2.0, label: "ต่ำกว่าค่าเฉลี่ย" },
    { min: 0, label: "ต้องพัฒนาด่วน" },
  ];
  return [...I].reverse().find((r) => score >= r.min) || I[I.length - 1];
}

function buildExportCSV(data) {
  const { ifeItems, efeItems, votes, history } = data;
  const allItems = [...ifeItems, ...efeItems];
  const allCats = [...IFE_CATS, ...EFE_CATS];
  const lines = [];

  lines.push("=== SUMMARY (ปัจจัยทั้งหมด) ===");
  lines.push(
    ["ลำดับ", "ประเภท IFE/EFE", "กล่อง SWOT", "ปัจจัย", "ข้อความ", "จำนวนคนโหวต", "คะแนนเฉลี่ย (1-5)", "น้ำหนัก normalize", "คะแนนถ่วงน้ำหนัก", "วันเวลาที่เพิ่ม"]
      .map(csvEscape)
      .join(",")
  );
  const calc = aggregate(allItems, votes);
  calc.forEach((item, idx) => {
    const c = allCats.find((x) => x.key === item.catKey) || {};
    const ifeefe = item.side === "ife" ? "IFE (ภายใน)" : "EFE (ภายนอก)";
    lines.push(
      [
        idx + 1,
        ifeefe,
        c.label || "",
        item.factor || "",
        item.text,
        item.voteCount,
        fmt2(item.avgRating),
        fmt2(item.avgNormW),
        fmt2(item.weighted),
        new Date(item.createdAt).toLocaleString("th-TH"),
      ]
        .map(csvEscape)
        .join(",")
    );
  });

  lines.push("");
  lines.push("=== คะแนนรวม IFE/EFE ===");
  const ifeTotal = mTotal(aggregate(ifeItems, votes));
  const efeTotal = mTotal(aggregate(efeItems, votes));
  lines.push(["ประเภท", "คะแนนรวม (/5.00)", "ผลตีความ"].map(csvEscape).join(","));
  lines.push(["IFE (ปัจจัยภายใน)", fmt2(ifeTotal), interp(ifeTotal).label].map(csvEscape).join(","));
  lines.push(["EFE (ปัจจัยภายนอก)", fmt2(efeTotal), interp(efeTotal).label].map(csvEscape).join(","));

  lines.push("");
  lines.push("=== RAW VOTES (คะแนนดิบทุกคนทุกปัจจัย) ===");
  lines.push(["ชื่อผู้โหวต", "ประเภท", "กล่อง SWOT", "ปัจจัย", "ข้อความ", "คะแนนที่ให้ (1-5)", "น้ำหนักดิบที่ให้ (1-10)", "เวลาที่โหวต"].map(csvEscape).join(","));
  allItems.forEach((item) => {
    const c = allCats.find((x) => x.key === item.catKey) || {};
    const ifeefe = item.side === "ife" ? "IFE" : "EFE";
    (votes[item.id] || []).forEach((v) => {
      lines.push(
        [v.name, ifeefe, c.label || "", item.factor || "", item.text, v.rating, v.rawWeight, new Date(v.ts).toLocaleString("th-TH")]
          .map(csvEscape)
          .join(",")
      );
    });
  });

  const allNames = [...new Set(allItems.flatMap((i) => (votes[i.id] || []).map((v) => v.name)))];
  lines.push("");
  lines.push("=== รายชื่อผู้กรอก/โหวตทั้งหมด ===");
  lines.push(["ลำดับ", "ชื่อ", "จำนวนปัจจัยที่โหวต"].map(csvEscape).join(","));
  allNames.forEach((name, idx) => {
    const count = allItems.filter((i) => (votes[i.id] || []).some((v) => v.name === name)).length;
    lines.push([idx + 1, name, count].map(csvEscape).join(","));
  });
  lines.push("");
  lines.push(`รวมผู้กรอกทั้งหมด,${allNames.length},คน`);

  lines.push("");
  lines.push("=== ประวัติการกรอกทั้งหมด (History Log) ===");
  lines.push(["เวลา", "การกระทำ", "รายละเอียด"].map(csvEscape).join(","));
  history.forEach((h) => {
    lines.push([new Date(h.ts).toLocaleString("th-TH"), h.action, h.detail].map(csvEscape).join(","));
  });

  return "\uFEFF" + lines.join("\n");
}

// ── Start ────────────────────────────────────────────────────────────────────
ensureStore().then(() => {
  app.listen(PORT, () => {
    console.log(`✅ SWOT Workshop backend running on http://localhost:${PORT}`);
    console.log(`   Data file: ${DATA_FILE}`);
  });
});