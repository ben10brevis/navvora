export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const { provider, apiKey, infoHash, magnet, fileIdx } = req.body || {};
    if (!provider || !apiKey) return res.status(400).json({ ok: false, error: "Provider and API key required." });
    const hash = String(infoHash || "").trim().toLowerCase();
    const magnetUri = magnet || (hash ? `magnet:?xt=urn:btih:${hash}` : "");
    if (!magnetUri) return res.status(400).json({ ok: false, error: "infoHash or magnet required." });

    if (provider === "realdebrid") {
      const auth = { Authorization: `Bearer ${apiKey}` };
      const addRes = await fetch("https://api.real-debrid.com/rest/1.0/torrents/addMagnet", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ magnet: magnetUri }),
      });
      const added = await addRes.json();
      if (!addRes.ok || !added.id) throw new Error(added.error || "Real-Debrid addMagnet failed");

      const infoRes = await fetch(`https://api.real-debrid.com/rest/1.0/torrents/info/${added.id}`, { headers: auth });
      const info = await infoRes.json();
      const files = (info.files || []).filter((f) => /\.(mp4|mkv|avi|webm|mov|m4v)$/i.test(f.path || ""));
      const targetFile =
        (Number.isInteger(fileIdx) && info.files?.find((f) => f.id === fileIdx + 1)) ||
        files.sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0] ||
        info.files?.[0];
      if (targetFile) {
        await fetch(`https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${added.id}`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ files: String(targetFile.id) }),
        });
      }
      const updatedRes = await fetch(`https://api.real-debrid.com/rest/1.0/torrents/info/${added.id}`, { headers: auth });
      const updated = await updatedRes.json();
      const link = updated.links?.[0];
      if (!link) throw new Error("Torrent not cached on Real-Debrid.");
      const unRes = await fetch("https://api.real-debrid.com/rest/1.0/unrestrict/link", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ link }),
      });
      const unrestricted = await unRes.json();
      if (!unRes.ok || !unrestricted.download) throw new Error(unrestricted.error || "Unrestrict failed");
      return res.status(200).json({ ok: true, url: unrestricted.download, filename: unrestricted.filename });
    }

    if (provider === "torbox") {
      const auth = { Authorization: `Bearer ${apiKey}` };
      const addRes = await fetch("https://api.torbox.app/v1/api/torrents/createtorrent", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ magnet: magnetUri, seed: "1" }),
      });
      const added = await addRes.json();
      const torrentId = added?.data?.torrent_id;
      if (!torrentId) throw new Error(added?.detail || "TorBox create failed");
      const listRes = await fetch(`https://api.torbox.app/v1/api/torrents/mylist?id=${torrentId}`, { headers: auth });
      const listData = await listRes.json();
      const files = listData?.data?.files || [];
      const best = (Number.isInteger(fileIdx) && files[fileIdx]) || files.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
      if (!best) throw new Error("No playable file found.");
      const dlRes = await fetch(`https://api.torbox.app/v1/api/torrents/requestdl?token=${encodeURIComponent(apiKey)}&torrent_id=${torrentId}&file_id=${best.id}`);
      const dlData = await dlRes.json();
      if (!dlData?.data) throw new Error(dlData?.detail || "TorBox link failed");
      return res.status(200).json({ ok: true, url: dlData.data, filename: best.name });
    }

    if (provider === "alldebrid") {
      const addRes = await fetch(`https://api.alldebrid.com/v4/magnet/upload?agent=navplay&apikey=${encodeURIComponent(apiKey)}&magnets[]=${encodeURIComponent(magnetUri)}`);
      const added = await addRes.json();
      const mag = added?.data?.magnets?.[0];
      if (!mag?.id) throw new Error(added?.error?.message || "AllDebrid upload failed");
      const stRes = await fetch(`https://api.alldebrid.com/v4/magnet/status?agent=navplay&apikey=${encodeURIComponent(apiKey)}&id=${mag.id}`);
      const st = await stRes.json();
      const links = st?.data?.magnets?.links || [];
      if (!links.length) throw new Error("Torrent not cached on AllDebrid.");
      const best = links.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
      const unRes = await fetch(`https://api.alldebrid.com/v4/link/unlock?agent=navplay&apikey=${encodeURIComponent(apiKey)}&link=${encodeURIComponent(best.link)}`);
      const unlocked = await unRes.json();
      if (!unlocked?.data?.link) throw new Error(unlocked?.error?.message || "AllDebrid unlock failed");
      return res.status(200).json({ ok: true, url: unlocked.data.link, filename: unlocked.data.filename });
    }

    if (provider === "premiumize") {
      const ddlRes = await fetch("https://www.premiumize.me/api/transfer/directdl", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apikey: apiKey, src: magnetUri }),
      });
      const data = await ddlRes.json();
      if (data.status !== "success" || !data.content?.length) throw new Error(data.message || "Premiumize failed");
      const best = data.content.filter((f) => /\.(mp4|mkv|avi|webm|mov|m4v)$/i.test(f.path || "")).sort((a, b) => (b.size || 0) - (a.size || 0))[0] || data.content[0];
      return res.status(200).json({ ok: true, url: best.link, filename: best.path });
    }

    return res.status(400).json({ ok: false, error: "Unsupported provider" });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err?.message || "Debrid resolution failed" });
  }
}
