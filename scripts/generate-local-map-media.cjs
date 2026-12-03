'use strict';
// Builds local-map-media.js from the media folders at the project root:
//   lineups/<Map>/<titre>.mp4   boosts/<Map>/<titre>.mp4   callouts/<Map>/<titre>.png
// The file name (without extension) is the title shown in the app.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const maps = ['Mirage', 'Inferno', 'Ancient', 'Nuke', 'Anubis', 'Dust II', 'Vertigo', 'Cache', 'Overpass'];
const videos = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const images = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const groups = {
  lineups: videos,
  // Boosts are usually videos, but a screenshot is accepted too.
  boosts: new Set([...videos, ...images]),
  callouts: images,
};
const mimeTypes = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
const catalog = [];
const skipped = [];
for (const [group, extensions] of Object.entries(groups)) {
  for (const map of maps) {
    const folder = path.join(root, group, map);
    if (!fs.existsSync(folder)) continue;
    for (const fileName of fs.readdirSync(folder).sort((a, b) => a.localeCompare(b, 'fr'))) {
      if (fileName.startsWith('.') || /^readme\.md$/i.test(fileName)) continue;
      const fullPath = path.join(folder, fileName);
      if (!fs.statSync(fullPath).isFile()) continue;
      const extension = path.extname(fileName).toLowerCase();
      if (!extensions.has(extension)) { skipped.push(path.join(group, map, fileName)); continue; }
      const title = fileName.slice(0, -extension.length).trim();
      catalog.push({
        map,
        group,
        title,
        fileName,
        mimeType: mimeTypes[extension],
        // URL-encoded so titles with #, ?, % or spaces load correctly.
        localPath: [group, map, fileName].map(encodeURIComponent).join('/'),
        mediaId: 'local:' + [group, map, title].join(':').toLowerCase(),
      });
    }
  }
}
const output = '// Generated from lineups/, boosts/ and callouts/; filenames are displayed as titles. Do not edit by hand.\n'
  + 'window.YUREI_LOCAL_MAP_MEDIA = ' + JSON.stringify(catalog, null, 2) + ';\n';
fs.writeFileSync(path.join(root, 'local-map-media.js'), output, 'utf8');
console.log('Generated local map media catalog (' + catalog.length + ' files).');
if (skipped.length) console.warn('Ignored (unsupported format for this folder):\n  ' + skipped.join('\n  '));
