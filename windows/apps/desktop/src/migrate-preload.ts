import { contextBridge, ipcRenderer } from 'electron';

const PREFIX = '--readx-migrate-secret=';
const arg = process.argv.find((item) => item.startsWith(PREFIX));
const secret = arg ? arg.slice(PREFIX.length) : '';

if (secret) {
  contextBridge.exposeInMainWorld('__READX_MIGRATE__', {
    submit: (dump: string) => ipcRenderer.send('readx-migrate:done', secret, dump),
    fail: (message: string) => ipcRenderer.send('readx-migrate:error', secret, message),
  });
}
