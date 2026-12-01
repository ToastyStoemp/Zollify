// The renderer's whole surface: a few invokes and one event. The handlers are in electron/main.ts.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('printFarm', {
  settings: { get: invoke('settings:get'), set: invoke('settings:set') },
  // A dropped File carries no path since Electron 32; this is the supported way to get it ('' when it has none).
  pathOf: (file) => webUtils.getPathForFile(file),
  pick: { exe: invoke('pick:exe'), profiles: invoke('pick:profiles'), models: invoke('pick:models') },
  zollify: {
    resume: invoke('zollify:resume'),
    login: invoke('zollify:login'),
    linkStart: invoke('zollify:linkStart'),
    linkPoll: invoke('zollify:linkPoll'),
    logout: invoke('zollify:logout'),
    catalog: invoke('zollify:catalog'),
  },
  printers: { setSecret: invoke('printer:setSecret'), test: invoke('printer:test'), testSlice: invoke('printer:testSlice') },
  library: { add: invoke('library:add'), itemInfo: invoke('library:itemInfo'), setThumb: invoke('library:setThumb') },
  costs: { write: invoke('costs:write') },
  plates: {
    plan: invoke('plates:plan'),
    slice: invoke('plates:slice'),
    start: invoke('plates:start'),
    startNext: invoke('plates:startNext'),
    mark: invoke('plates:mark'),
    remove: invoke('plates:remove'),
    again: invoke('plates:again'),
    open: invoke('plates:open'),
    setSettings: invoke('plates:setSettings'),
    fitTime: invoke('plates:fitTime'),
  },
  counts: { fill: invoke('counts:fill') },
  materials: { list: invoke('materials:list') },
  scene: { plate: invoke('scene:plate'), model: invoke('scene:model') },
  farm: {
    state: invoke('farm:state'),
    sync: invoke('farm:sync'),
    tick: invoke('farm:tick'),
    onUpdate: (cb) => {
      const handler = (_e, state) => cb(state);
      ipcRenderer.on('farm:update', handler);
      return () => ipcRenderer.off('farm:update', handler);
    },
  },
});
