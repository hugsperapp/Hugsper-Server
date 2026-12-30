const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hugsper", {
  connect: () => ipcRenderer.invoke("connect"),
  copy: () => ipcRenderer.invoke("copy"),
  dashboard: () => ipcRenderer.invoke("dashboard"),
  reports: () => ipcRenderer.invoke("reports"),
  seen: (ids) => ipcRenderer.invoke("seen", ids),
  onChange: (work) => ipcRenderer.on("changed", () => work()),
});
