import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  session as electronSession,
} from 'electron';
import { ChildProcess, spawn } from 'child_process';
import net from 'net';
import path from 'path';

// Clear proxy env vars that interfere with LiveKit WebSocket connections in WSL
delete process.env.ALL_PROXY;
delete process.env.all_proxy;
delete process.env.HTTPS_PROXY;
delete process.env.https_proxy;
delete process.env.HTTP_PROXY;
delete process.env.http_proxy;

// Fix WebRTC connectivity in WSL:
// 1. Use OS DNS resolver (Chromium's async DNS fails for P2P ICE candidates in WSL)
// 2. Restrict WebRTC to default public interface (avoids Tailscale/VPN interference)
app.commandLine.appendSwitch('disable-features', 'AsyncDns');
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'default_public_interface_only');

const isDev = !app.isPackaged;
let mainWindow: BrowserWindow | null = null;
let nextProcess: ChildProcess | null = null;

function getRandomPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function waitForServer(url: string, timeout = 30000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      import('http')
        .then(({ default: http }) => {
          const req = http.get(url, (res) => {
            res.resume();
            resolve();
          });
          req.on('error', () => {
            if (Date.now() - start > timeout) reject(new Error('Server start timeout'));
            else setTimeout(check, 300);
          });
          req.end();
        })
        .catch(() => setTimeout(check, 300));
    };
    check();
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Claw Voice Assistant',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Bypass proxy for all requests (LiveKit WSS needs direct connection)
  await electronSession.defaultSession.setProxy({ mode: 'direct' });

  electronSession.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const allowed = ['media', 'display-capture', 'mediaKeySystem'];
    callback(allowed.includes(permission));
  });

  // In dev mode, don't enforce CSP (Next.js HMR and eval need it loose).
  // In production, set a permissive CSP that allows LiveKit connections.
  if (!isDev) {
    electronSession.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; connect-src 'self' wss: https: ws://localhost:* http://localhost:*; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data: blob: https:;",
          ],
        },
      });
    });
  }

  if (isDev) {
    await waitForServer('http://localhost:5178');
    mainWindow.loadURL('http://localhost:5178');
    mainWindow.webContents.setWebRTCIPHandlingPolicy('default_public_interface_only');
    mainWindow.webContents.openDevTools();
  } else {
    const port = await getRandomPort();
    const standaloneDir = path.join(process.resourcesPath!, 'standalone');
    const serverPath = path.join(standaloneDir, 'server.js');

    nextProcess = spawn('node', [serverPath], {
      env: { ...process.env, PORT: String(port), HOSTNAME: 'localhost', CLAW_DESKTOP: '1' },
      cwd: standaloneDir,
    });

    nextProcess.stdout?.on('data', (data) => console.log(`[next] ${data}`));
    nextProcess.stderr?.on('data', (data) => console.error(`[next] ${data}`));

    await waitForServer(`http://localhost:${port}`);
    mainWindow.loadURL(`http://localhost:${port}`);
    mainWindow.webContents.setWebRTCIPHandlingPolicy('default_public_interface_only');
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('get-desktop-sources', async () => {
  const sources = await desktopCapturer.getSources({ types: ['window', 'screen'] });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    thumbnail: s.thumbnail.toDataURL(),
  }));
});

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  nextProcess?.kill();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
