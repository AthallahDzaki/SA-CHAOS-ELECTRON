import path from "path";

let electronMod = null;
try {
  electronMod = await import("electron");
} catch {}
const BrowserWindow = electronMod?.BrowserWindow || electronMod?.default?.BrowserWindow || null;
const electronSession = electronMod?.session || electronMod?.default?.session || null;

const YT_PARTITION = "persist:sa-chaos-youtube";
// Clean standard Chrome UA (without "Electron") so Google OAuth allows sign-in
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const AUTH_COOKIE_NAMES = ["SAPISID", "__Secure-3PAPISID", "SID", "__Secure-3PSID"];

/**
 * Manages authenticated YouTube / Google session via an isolated Electron BrowserWindow
 * so YouTube search & metadata requests include valid session cookies (anti-bot protection).
 */
export class YouTubeAuthSession {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.storagePath = path.resolve(localConfig.rootPath, "youtube-auth-session.json");
    this.activeWindow = null;
    this.state = this.loadSavedSession();
  }

  loadSavedSession() {
    const saved = this.localConfig.readJSON(this.storagePath, null);
    if (!saved || typeof saved !== "object" || !saved.cookies) {
      return {
        authenticated: false,
        accountName: "",
        cookies: {},
        updatedAt: null,
      };
    }
    const hasAuth = AUTH_COOKIE_NAMES.some((k) => Boolean(saved.cookies[k]));
    return {
      authenticated: hasAuth,
      accountName: String(saved.accountName || ""),
      cookies: saved.cookies || {},
      updatedAt: saved.updatedAt || null,
    };
  }

  persist() {
    this.localConfig.writeJSON(this.storagePath, this.state);
    this.sseHub?.broadcast("youtube", "auth", this.getStatus());
  }

  getStatus() {
    return {
      authenticated: Boolean(this.state.authenticated),
      accountName: this.state.accountName || (this.state.authenticated ? "YouTube Account" : ""),
      cookieCount: Object.keys(this.state.cookies || {}).length,
      updatedAt: this.state.updatedAt,
      electronAvailable: Boolean(BrowserWindow && electronSession),
    };
  }

  getCookieHeader() {
    const entries = Object.entries(this.state.cookies || {}).filter(([, v]) => Boolean(v));
    if (entries.length === 0) return "";
    return entries.map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async openLoginWindow() {
    if (!BrowserWindow || !electronSession) {
      return { ok: false, message: "Login YouTube hanya tersedia di aplikasi Desktop Electron." };
    }

    if (this.activeWindow && !this.activeWindow.isDestroyed()) {
      this.activeWindow.focus();
      return { ok: true, pending: true, message: "Jendela login YouTube sudah terbuka." };
    }

    const ses = electronSession.fromPartition(YT_PARTITION);
    ses.setUserAgent(CHROME_UA);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        if (this.activeWindow && !this.activeWindow.isDestroyed()) {
          try {
            this.activeWindow.close();
          } catch {}
        }
        this.activeWindow = null;
        resolve(res);
      };

      const win = new BrowserWindow({
        width: 520,
        height: 700,
        title: "Login YouTube (Anti-Bot) — SA-CHAOS",
        autoHideMenuBar: true,
        webPreferences: {
          partition: YT_PARTITION,
          nodeIntegration: false,
          contextIsolation: true,
        },
      });

      this.activeWindow = win;
      win.webContents.setUserAgent(CHROME_UA);
      win.loadURL("https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F");

      const checkCookies = async () => {
        if (win.isDestroyed()) return;
        try {
          const allCookies = await ses.cookies.get({});
          const ytCookies = allCookies.filter(
            (c) =>
              c.domain &&
              (c.domain.includes("youtube.com") || c.domain.includes("google.com")) &&
              c.value
          );
          const map = {};
          for (const c of ytCookies) {
            map[c.name] = c.value;
          }
          const isLoggedIn = AUTH_COOKIE_NAMES.some((k) => Boolean(map[k]));
          const currentUrl = win.webContents.getURL() || "";
          if (isLoggedIn && currentUrl.includes("youtube.com")) {
            let accountName = "YouTube Connected";
            try {
              const detected = await win.webContents.executeJavaScript(
                `(() => {
                  const el = document.querySelector('#account-name, yt-formatted-string#account-name, button#avatar-btn img');
                  return el?.textContent?.trim() || el?.getAttribute?.('alt') || '';
                })()`
              );
              if (detected) accountName = String(detected).trim();
            } catch {}

            this.state = {
              authenticated: true,
              accountName,
              cookies: map,
              updatedAt: Date.now(),
            };
            this.persist();
            finish({ ok: true, status: this.getStatus() });
          }
        } catch {}
      };

      const pollTimer = setInterval(checkCookies, 1500);
      win.webContents.on("did-finish-load", checkCookies);
      win.on("closed", () => {
        if (!settled) {
          finish({ ok: false, cancelled: true, message: "Login YouTube dibatalkan.", status: this.getStatus() });
        }
      });
    });
  }

  async logout() {
    this.state = {
      authenticated: false,
      accountName: "",
      cookies: {},
      updatedAt: null,
    };
    this.persist();
    try {
      if (electronSession) {
        const ses = electronSession.fromPartition(YT_PARTITION);
        await ses.clearStorageData({ storages: ["cookies"] });
      }
    } catch {}
    return this.getStatus();
  }
}
