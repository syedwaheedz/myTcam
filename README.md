# myTShare

A small tool for getting apps you build onto your LG webOS screen (TV or smart monitor) without going through the LG Content Store.

Drag an `.ipk` into the browser page and myTShare installs it on the screen and launches it. You can also run `npx mytshare deploy ./my-app` to package, install and launch an app from its source folder. It wraps LG's official [webOS CLI](https://webostv.developer.lge.com/develop/tools/cli-introduction) (`ares-*`, installed automatically), so it uses the supported Developer Mode path and doesn't need root.

```
 your PC  ──(myTShare: web UI / CLI)──►  ares-install over SSH :9922  ──►  LG webOS screen (Developer Mode)
```

## 1. One-time setup on the screen

1. Create a free account at [webostv.developer.lge.com](https://webostv.developer.lge.com) (top-right "Sign in").
2. On the screen, open **Apps / LG Content Store**, search for **Developer Mode**, install it, open it and sign in with that account.
3. Turn **Dev Mode Status** ON. The screen restarts.
4. Open Developer Mode again and turn **Key Server** ON. Note the **IP** and the **6-character passphrase** it shows.
5. Your PC and the screen must be on the same network.

> **Monitors (e.g. UltraGear with webOS, firmware 03.x):** if searching the store for "Developer Mode" finds nothing, LG doesn't offer Developer Mode for that model/region, and no tool can sideload apps onto it without rooting. Let us know and we'll look at an alternative, such as hosting your app as a web page and opening it in the screen's built-in Web Browser.

## 2. Run myTShare on your PC

Requires Node.js 18 or newer.

```bash
npm install
npm start            # opens http://localhost:8765
```

On the page, open **Pair a new screen**, enter a name (e.g. `ultragear`), the IP and the passphrase, then click **Pair**. After that:

- **Drop an `.ipk`** onto the page to install it (it launches automatically if "Launch after installing" is ticked).
- **Your installed apps:** launch, close or uninstall apps you've sideloaded.
- **Extend dev session:** Developer Mode turns itself off after about **50 hours**. This button resets the timer for you, so you don't have to open the app on the screen. Your apps disappear if the session expires.

`npm start -- --lan` lets other machines on your network use the page (for example a teammate's laptop). Anyone who can reach the page can install apps on your screen, so only do this on a network you trust.

## CLI

```bash
npx mytshare pair ultragear 192.168.1.40 AB12CD   # one-time pairing (also sets default)
npx mytshare deploy examples/hello-tv               # package a folder → install → launch
npx mytshare deploy dist/com.me.app_1.0.0_all.ipk   # install a ready-made .ipk
npx mytshare apps                                   # list sideloaded apps
npx mytshare uninstall com.me.app
npx mytshare extend                                 # reset the 50h Developer Mode timer
npx mytshare devices
```

The command is lowercase (`mytshare`) so it is easy to type. Add `-d <name>` to target a screen other than the default.

## Building your own app

A webOS web app is just a folder with `index.html` and an `appinfo.json`. See [`examples/hello-tv`](examples/hello-tv) and try it with `npx mytshare deploy examples/hello-tv`. React, Vue and other frameworks work too: build them, add `appinfo.json` + an icon to the build output, and deploy that folder.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Failed to get ssh private key` while pairing | The Developer Mode app must be open with **Key Server ON**. Double-check the IP and passphrase. |
| `ECONNREFUSED` / timeouts | The screen is off or asleep, or Dev Mode Status is off (the session may have expired). Re-enable it and click **Extend dev session**. |
| App installed but not on the home screen | Look under **Apps**. Sideloaded apps are listed there, not in the store. |
