#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const ares = require('../lib/ares');

const HELP = `tvshare - send your own apps to an LG webOS TV / monitor

Usage:
  tvshare serve [--port 8765] [--lan]     Open the drag-and-drop web UI (default http://localhost:8765)
  tvshare pair <name> <ip> <passphrase>   Pair a screen running the Developer Mode app
  tvshare devices                         List paired screens
  tvshare deploy <app-dir|file.ipk> [-d device] [--no-launch]
                                          Package (if a folder), install and launch an app
  tvshare apps [-d device]                List apps you have installed
  tvshare uninstall <appId> [-d device]   Remove an app
  tvshare extend [-d device]              Reset the 50-hour Developer Mode session timer
`;

function opt(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function flag(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  const device = opt(args, '-d') || opt(args, '--device');

  switch (cmd) {
    case 'serve': {
      const port = Number(opt(args, '--port') || process.env.PORT || 8765);
      const host = flag(args, '--lan') ? '0.0.0.0' : '127.0.0.1';
      require('../lib/server').serve({ port, host });
      return;
    }
    case 'pair': {
      const [name, host, passphrase] = args;
      if (!passphrase) throw new Error('Usage: tvshare pair <name> <ip> <passphrase>');
      await ares.addDevice({ name, host, passphrase });
      await ares.setDefault(name);
      console.log(`Paired "${name}" (${host}) and set it as the default device.`);
      return;
    }
    case 'devices': {
      for (const d of await ares.listDevices()) {
        console.log(`${d.isDefault ? '*' : ' '} ${d.name.padEnd(16)} ${d.host}:${d.port}  ${d.description || ''}`);
      }
      return;
    }
    case 'deploy': {
      const target = args[0];
      if (!target) throw new Error('Usage: tvshare deploy <app-dir|file.ipk>');
      const noLaunch = flag(args, '--no-launch');
      let ipk = path.resolve(target);
      if (fs.statSync(ipk).isDirectory()) {
        console.log('Packaging...');
        ipk = await ares.packageApp(ipk, fs.mkdtempSync(path.join(os.tmpdir(), 'tvshare-')));
        console.log(`Built ${path.basename(ipk)}`);
      }
      console.log('Installing...');
      await ares.install(device, ipk);
      const appId = await ares.appIdFromIpk(ipk);
      console.log(`Installed ${appId || path.basename(ipk)}`);
      if (appId && !noLaunch) {
        await ares.launch(device, appId);
        console.log('Launched.');
      }
      return;
    }
    case 'apps':
      console.log((await ares.listApps(device)).join('\n') || '(no apps installed)');
      return;
    case 'uninstall':
      if (!args[0]) throw new Error('Usage: tvshare uninstall <appId>');
      await ares.uninstall(device, args[0]);
      console.log(`Removed ${args[0]}`);
      return;
    case 'extend':
      console.log(await ares.extendDevSession(device));
      return;
    default:
      process.stdout.write(HELP);
      if (cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
