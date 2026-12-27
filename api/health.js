export default function handler(_req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.status(200).json({ ok: true, name: "NavPlay Web (Vercel)", version: "2.0.0", ffmpeg: false, streamProxy: false });
}
