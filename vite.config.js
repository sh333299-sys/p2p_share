import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

function localSignalingPlugin() {
  const rooms = new Map();

  const handleMiddleware = (req, res, next) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Chunk-Index"
    };

    const sendJson = (data, status = 200) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        ...corsHeaders
      });
      res.end(JSON.stringify(data));
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (url.pathname === "/api/room/create" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const offer = parsed.offer;
          let code = parsed.code ? String(parsed.code).trim() : "";
          if (!/^\d{4}$/.test(code)) {
            do {
              code = Math.floor(1000 + Math.random() * 9000).toString();
            } while (rooms.has(code));
          }

          const cutoff = Date.now() - 15 * 60 * 1000;
          for (const [k, v] of rooms.entries()) {
            if (v.createdAt < cutoff) rooms.delete(k);
          }

          rooms.set(code, {
            offer,
            answer: null,
            createdAt: Date.now(),
            relay: { files: [], current: null, chunks: new Map() }
          });
          sendJson({ code });
        } catch (e) {
          sendJson({ error: "Invalid payload" }, 400);
        }
      });
      return;
    }

    // Relay: start a file over local TCP
    const relayStartMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/relay\/start$/);
    if (relayStartMatch && req.method === "POST") {
      const room = rooms.get(relayStartMatch[1]);
      if (!room) return sendJson({ error: "Room not found" }, 404);

      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const meta = JSON.parse(body);
          room.relay.chunks.clear();
          room.relay.current = { ...meta, receivedByServer: 0, done: false };
          sendJson({ ok: true });
        } catch (e) {
          sendJson({ error: "Invalid metadata" }, 400);
        }
      });
      return;
    }

    // Relay: upload binary chunk over local TCP
    const relayChunkUploadMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/relay\/chunk$/);
    if (relayChunkUploadMatch && req.method === "POST") {
      const room = rooms.get(relayChunkUploadMatch[1]);
      if (!room || !room.relay.current) return sendJson({ error: "No active relay" }, 404);

      const index = Number(req.headers["x-chunk-index"] || 0);
      const parts = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(parts);
        room.relay.chunks.set(index, buf);
        room.relay.current.receivedByServer = index + 1;
        sendJson({ ok: true, buffered: room.relay.chunks.size });
      });
      return;
    }

    // Relay: mark file finished
    const relayEndMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/relay\/end$/);
    if (relayEndMatch && req.method === "POST") {
      const room = rooms.get(relayEndMatch[1]);
      if (!room || !room.relay.current) return sendJson({ error: "No active relay" }, 404);
      room.relay.current.done = true;
      sendJson({ ok: true });
      return;
    }

    // Relay: receiver checks current file metadata & available chunk count
    const relayMetaMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/relay\/meta$/);
    if (relayMetaMatch && req.method === "GET") {
      const room = rooms.get(relayMetaMatch[1]);
      if (!room) return sendJson({ error: "Room not found" }, 404);
      return sendJson({ current: room.relay.current });
    }

    // Relay: receiver downloads raw binary chunk (and frees it from server RAM)
    const relayChunkGetMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/relay\/chunk\/(\d+)$/);
    if (relayChunkGetMatch && req.method === "GET") {
      const room = rooms.get(relayChunkGetMatch[1]);
      const index = Number(relayChunkGetMatch[2]);
      if (!room || !room.relay.chunks.has(index)) {
        res.writeHead(404, corsHeaders);
        res.end();
        return;
      }
      const buf = room.relay.chunks.get(index);
      room.relay.chunks.delete(index);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": buf.length,
        ...corsHeaders
      });
      res.end(buf);
      return;
    }

    if (url.pathname.startsWith("/api/room/") && !url.pathname.endsWith("/answer") && req.method === "GET") {
      const code = url.pathname.replace("/api/room/", "").trim();
      const room = rooms.get(code);
      if (!room) {
        return sendJson({ error: "Room not found" }, 404);
      }
      return sendJson({ offer: room.offer, answer: room.answer });
    }

    if (url.pathname.startsWith("/api/room/") && url.pathname.endsWith("/answer") && req.method === "POST") {
      const code = url.pathname.replace("/api/room/", "").replace("/answer", "").trim();
      const room = rooms.get(code);
      if (!room) {
        return sendJson({ error: "Room not found" }, 404);
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const { answer } = JSON.parse(body);
          room.answer = answer;
          sendJson({ success: true });
        } catch (e) {
          sendJson({ error: "Invalid payload" }, 400);
        }
      });
      return;
    }

    next();
  };

  return {
    name: "local-signaling",
    configureServer(server) {
      server.middlewares.use(handleMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleMiddleware);
    }
  };
}

const buildNumber = Number(process.env.GITHUB_RUN_NUMBER || 0);
const appVersion = `1.0.${buildNumber}`;

export default defineConfig({
  plugins: [react(), localSignalingPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __BUILD_NUMBER__: buildNumber
  },
  server: {
    host: true,
    port: 5173
  },
  preview: {
    host: true,
    port: 5173
  }
});
