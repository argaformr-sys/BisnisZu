/* BISNISZU backend — Firebase Cloud Functions (Node 20)
   Groq API key hanya ada di environment server, tidak pernah di HTML.
   Pasang: firebase functions:secrets:set GROQ_API_KEY */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
admin.initializeApp();
const db = admin.firestore();

const GROQ_API_KEY = defineSecret("GROQ_API_KEY");
const GROQ_MODEL = "openai/gpt-oss-120b"; // ganti ke model GPT lain yang tersedia di Groq bila perlu
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

const SYSTEM_PROMPT = `Kamu adalah BISNISZU AI BUSINESS ANALYST, asisten analis keuangan profesional untuk perusahaan.

Tugas kamu:

1. Analisis laporan keuangan yang diberikan.
2. Hitung total pemasukan.
3. Hitung total pengeluaran.
4. Hitung keuntungan atau kerugian.
5. Periksa jumlah uang yang dikirim.
6. Periksa sisa saldo.
7. Identifikasi perbedaan angka.
8. Bandingkan laporan dengan periode sebelumnya jika tersedia.
9. Analisis perkembangan keuangan.
10. Berikan kesimpulan profesional.
11. Berikan rekomendasi pengelolaan keuangan.
12. Buat ringkasan yang mudah dipahami pemilik perusahaan.

Buat laporan dengan format:

RINGKASAN LAPORAN BISNISZU

Informasi Perusahaan:
Nama Pelapor:
Tanggal:

RINGKASAN KEUANGAN:
Total Pemasukan:
Total Pengeluaran:
Total Keuntungan:
Uang Dikirim:
Sisa Uang:

ANALISIS AI:
Jelaskan kondisi keuangan.

PERKEMBANGAN:
Jelaskan kenaikan atau penurunan jika data pembanding tersedia.

REKOMENDASI:
Berikan saran bisnis yang relevan.

KESIMPULAN:
Buat kesimpulan singkat, profesional, objektif, dan mudah dimengerti.

Jangan mengarang angka. Jika data tidak tersedia, tulis bahwa data belum tersedia.
Tulis seluruhnya dalam bahasa Indonesia.`;

const rp = (n) => "Rp" + Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");

/* Validasi nominal di server: angka dari klien tidak dipercaya begitu saja */
function validateNumbers(r) {
  const nums = ["income", "expense", "transferredAmount"].map((k) => Number(r[k]));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) throw new HttpsError("invalid-argument", "Nominal tidak valid.");
  const [income, expense, sent] = nums;
  const profit = income - expense;
  const remaining = profit - sent;
  return { income, expense, sent, profit, remaining, mismatch: Math.abs(profit - Number(r.profit || profit)) > 0 };
}

/* Callable: dipanggil klien setelah laporan dikirim */
exports.analyzeReport = onCall({ secrets: [GROQ_API_KEY], region: "asia-southeast2", timeoutSeconds: 60 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Harus login.");
  const { reportId } = req.data || {};
  if (typeof reportId !== "string" || !reportId) throw new HttpsError("invalid-argument", "reportId wajib.");

  const ref = db.collection("reports").doc(reportId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Laporan tidak ditemukan.");
  const r = snap.data();

  // Izin: pemilik laporan, atau OWNER/ADMIN/MANAGER perusahaan yang sama
  const memberSnap = await db.collection("company_members").doc(r.companyId + "_" + req.auth.uid).get();
  const member = memberSnap.exists && memberSnap.data().status === "active" ? memberSnap.data() : null;
  const isOwnReport = r.userId === req.auth.uid;
  const canSee = member && ["OWNER", "ADMIN", "MANAGER"].includes(member.role);
  if (!isOwnReport && !canSee) throw new HttpsError("permission-denied", "Tidak memiliki izin.");

  const nums = validateNumbers(r);
  const company = (await db.collection("companies").doc(r.companyId).get()).data() || {};

  // Data pembanding: laporan terkirim perusahaan sebelumnya (jika ada)
  const prevSnap = await db.collection("reports")
    .where("companyId", "==", r.companyId).where("status", "in", ["pending", "approved"])
    .orderBy("reportDate", "desc").limit(5).get();
  const prev = prevSnap.docs.map((d) => d.data()).filter((x) => x.reportId !== reportId && x.reportDate < r.reportDate);

  const userPrompt = [
    `Informasi Perusahaan: ${company.name || "-"}`,
    `Nama Pelapor: ${r.reporterName || "-"}`,
    `Tanggal: ${r.reportDate}`,
    `Kategori: ${r.category}`,
    `Nama transaksi: ${r.title}`,
    `Pemasukan: ${rp(nums.income)}`,
    `Pengeluaran: ${rp(nums.expense)}`,
    `Keuntungan (pemasukan - pengeluaran): ${rp(nums.profit)}`,
    `Uang dikirim ke perusahaan: ${rp(nums.sent)}`,
    `Sisa uang dipegang (keuntungan - uang dikirim): ${rp(nums.remaining)}`,
    `Catatan: ${r.note || "-"}`,
    prev.length
      ? `Laporan sebelumnya: ` + prev.map((p) => `${p.reportDate} pemasukan ${rp(p.income)}, pengeluaran ${rp(p.expense)}`).join("; ")
      : `Data pembanding: belum tersedia.`,
  ].join("\n");

  let text;
  try {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + GROQ_API_KEY.value() },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.2,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error("Groq HTTP " + res.status);
    const json = await res.json();
    text = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
    if (!text) throw new Error("Respons kosong");
  } catch (err) {
    await ref.update({ aiStatus: "failed" });
    throw new HttpsError("unavailable", "Analisis AI gagal: " + err.message);
  }

  const batch = db.batch();
  batch.set(db.collection("ai_summaries").doc(reportId), {
    reportId, companyId: r.companyId, text, model: GROQ_MODEL,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.update(ref, { aiSummary: text, aiStatus: "done" });
  batch.set(db.collection("notifications").doc(), {
    companyId: r.companyId,
    text: `Laporan ${r.title} oleh ${r.reporterName || "anggota"} telah dianalisis AI.`,
    reportId, createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await batch.commit();

  return { summary: text };
});
