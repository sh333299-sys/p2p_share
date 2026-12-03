import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

function localSignalingPlugin() {
  const rooms = new Map();

  const handleMiddleware = (req, res, next) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    const sendJson = (data, status = 200) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      });
      res.end(JSON.stringify(data));
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      });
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
          // Use the client-provided 4-digit code if valid, otherwise generate one
          let code = parsed.code ? String(parsed.code).trim() : "";
          if (!/^\d{4}$/.test(code)) {
            do {
              code = Math.floor(1000 + Math.random() * 9000).toString();
            } while (rooms.has(code));
          }

          // Clean up rooms older than 15 minutes
          const cutoff = Date.now() - 15 * 60 * 1000;
          for (const [k, v] of rooms.entries()) {
            if (v.createdAt < cutoff) rooms.delete(k);
          }

          rooms.set(code, { offer, answer: null, createdAt: Date.now() });
          sendJson({ code });
        } catch (e) {
          sendJson({ error: "Invalid payload" }, 400);
        }
      });
      return;
    }

    if (url.pathname.startsWith("/api/room/") && !url.pathname.endsWith("/answer") && req.method === "GET") {
      const code = url.pathname.replace("/api/room/", "").trim();
      const room = rooms.get(code);
      if (!room) {
        return sendJson({ error: "Room not found" }, 404);
      }
      return sendJson(room);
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
