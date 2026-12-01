// Electron's installer and Packager must find the same archive on an offline rebuild.
process.env.electron_config_cache = require('node:path').resolve('.cache/electron');
require('electron/install.js');
