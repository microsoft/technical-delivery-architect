/* ============================================================
   Technical Delivery Architect — Electron Main Process
   Creates the desktop window, starts the internal Express server.
   Auth via Azure CLI — Work IQ handles Graph API internally.
   ============================================================ */

const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");

let mainWindow = null;
let serverPort = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 800,
    minHeight: 600,
    title: "Technical Delivery Architect",
    icon: path.join(__dirname, "public", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  });

  mainWindow.setMenuBarVisibility(false);

  // Load the app once the Express server is ready
  mainWindow.loadURL(`http://localhost:${serverPort}`);

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// ------------- IPC handlers -------------

ipcMain.handle("auth:status", () => {
  const { isAuthenticated, getUserName } = require("./auth/msalConfig");
  return { authenticated: isAuthenticated(), name: getUserName() };
});

ipcMain.handle("auth:login", async () => {
  const { login } = require("./auth/msalConfig");
  try {
    const result = await login();
    return { success: true, name: result.name };
  } catch (err) {
    console.error("Login failed:", err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("auth:logout", () => {
  const { logout } = require("./auth/msalConfig");
  logout();
  return { ok: true };
});

// ---------- Draw.io diagram → PNG export via offscreen window ----------

ipcMain.handle("drawio:export-png", async (_event, { viewerUrl }) => {
  const offscreen = new BrowserWindow({
    width: 1200,
    height: 900,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    await offscreen.loadURL(viewerUrl);

    // Wait for the diagram to fully render by checking that:
    // 1. An SVG with actual drawn content (paths/rects/shapes) exists
    // 2. The SVG content has stabilised (no new children for 1.5s)
    // 3. All embedded <image> elements have loaded
    // Max total wait: ~25 seconds
    try {
      await offscreen.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const MAX_WAIT = 25000;
          const start = Date.now();

          function checkReady() {
            if (Date.now() - start > MAX_WAIT) return resolve();
            const svg = document.querySelector("svg");
            // Need actual drawn shapes, not just an empty SVG shell
            const shapes = svg
              ? svg.querySelectorAll("path, rect, ellipse, polygon, foreignObject, g > a")
              : [];
            if (!svg || shapes.length < 3) {
              return setTimeout(checkReady, 300);
            }
            // SVG has content — now wait for it to stabilise (no new children)
            waitStable(svg);
          }

          function waitStable(svg) {
            let lastCount = svg.querySelectorAll("*").length;
            let stableChecks = 0;
            const STABLE_NEEDED = 4;  // 4 consecutive checks × 500ms = 2s stable
            function tick() {
              if (Date.now() - start > MAX_WAIT) return resolve();
              const count = svg.querySelectorAll("*").length;
              if (count === lastCount) {
                stableChecks++;
                if (stableChecks >= STABLE_NEEDED) return waitImages(svg);
              } else {
                stableChecks = 0;
                lastCount = count;
              }
              setTimeout(tick, 500);
            }
            tick();
          }

          function waitImages(svg) {
            const imgs = svg.querySelectorAll("image");
            if (!imgs.length) return resolve();
            let pending = 0;
            function done() { if (--pending <= 0) resolve(); }
            imgs.forEach(img => {
              const href = img.getAttribute("href") ||
                img.getAttributeNS("http://www.w3.org/1999/xlink", "href");
              if (!href) return;
              pending++;
              const probe = new Image();
              probe.onload = probe.onerror = done;
              probe.src = href;
            });
            if (pending === 0) resolve();
            // Safety net
            setTimeout(resolve, 8000);
          }

          checkReady();
        })
      `);
    } catch {
      // Script injection can fail during navigation; fall through
    }

    // Final settle for repaint
    await new Promise((r) => setTimeout(r, 500));

    // Clean up viewer chrome for a clean capture
    await offscreen.webContents.insertCSS(`
      body { background: #fff !important; }
      .geToolbar, .geMenubar, .geFooter,
      .geDialog, .geBackdrop, .mxWindow { display: none !important; }
    `);
    await new Promise((r) => setTimeout(r, 300));

    const image = await offscreen.webContents.capturePage();
    const pngBuffer = image.toPNG();

    if (!pngBuffer || pngBuffer.length === 0) return null;
    return "data:image/png;base64," + pngBuffer.toString("base64");
  } catch (err) {
    console.error("[drawio:export-png] Error:", err.message);
    return null;
  } finally {
    if (!offscreen.isDestroyed()) offscreen.destroy();
  }
});

// ------------- Boot sequence -------------

app.whenReady().then(async () => {
  // 1. Start Express server on a random available port
  const { startServer } = require("./server");
  serverPort = await startServer(0);

  // 2. Create & show window (login screen will be displayed)
  createWindow();
});

app.on("window-all-closed", () => {
  // Gracefully shut down the Copilot SDK client
  const { stopClient } = require("./lib/copilot");
  stopClient().catch(() => {}).finally(() => app.quit());
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
