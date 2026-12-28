#!/bin/sh
# Build the Android APK without the Android SDK.
# Needs: javac (JDK 11+), apktool 2.9.x jar, uber-apk-signer jar, dx (from dex2jar 2.1),
# and static Node binaries from vercel/pkg-fetch v3.4: node-v18.5.0-linuxstatic-arm64 (NODE_ARM64, required)
# and node-v18.5.0-linuxstatic-armv7 (NODE_ARM32, optional: for 32-bit Android TV boxes and older phones).
#   APKTOOL=apktool.jar UAS=uber-apk-signer.jar DX=dx-27.0.3.jar NODE_ARM64=node-...-arm64 [NODE_ARM32=node-...-armv7] sh tools/build-apk.sh
set -e
R=$(cd "$(dirname "$0")/.." && pwd); W=${WORK:-/tmp/mytcam-apk}; V=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$R/webos/appinfo.json")
rm -rf "$W"; mkdir -p "$W/stubs" "$W/classes" "$W/stage/app/tools" "$W/stage/app/android"
javac --release 8 -nowarn -d "$W/stubs" $(find "$R/android/stubs" -name '*.java')
# The app unpacks its files again whenever this stamp changes, so every build gets a new one.
mkdir -p "$W/src/com/mytcam/app"
sed "s/static final String VERSION = \".*\";/static final String VERSION = \"$V-$(date +%s)\";/" "$R/android/src/com/mytcam/app/MainActivity.java" > "$W/src/com/mytcam/app/MainActivity.java"
javac --release 8 -nowarn -cp "$W/stubs" -d "$W/classes" "$W/src/com/mytcam/app/MainActivity.java"
java -cp "$DX" com.android.dx.command.Main --dex --min-sdk-version=24 --output="$W/classes.dex" "$W/classes"
cp -r "$R/webos" "$W/stage/app/"; rm -rf "$W/stage/app/webos/service/node_modules"
cp "$R/tools/bridge.js" "$R/tools/sdk-test.js" "$W/stage/app/tools/"; cp "$R/android/start.js" "$W/stage/app/android/"
cp -r "$R/android/apk" "$W/apk"; mkdir -p "$W/apk/assets" "$W/apk/lib/arm64-v8a"
(cd "$W/stage" && zip -qr -X "$W/apk/assets/app.zip" app)
cp "$NODE_ARM64" "$W/apk/lib/arm64-v8a/libnode.so"; cp "$W/classes.dex" "$W/apk/"
if [ -n "$NODE_ARM32" ] && [ -f "$NODE_ARM32" ]; then mkdir -p "$W/apk/lib/armeabi-v7a"; cp "$NODE_ARM32" "$W/apk/lib/armeabi-v7a/libnode.so"; echo "including 32-bit ARM (armeabi-v7a)"; fi
java -jar "$APKTOOL" b "$W/apk" -o "$W/unsigned.apk"
# Sign with the release keystore when provided (KEYSTORE/KS_PASS/KS_ALIAS), else a debug key.
if [ -n "$KEYSTORE" ] && [ -f "$KEYSTORE" ]; then
  java -jar "$UAS" -a "$W/unsigned.apk" -o "$W/signed" --allowResign \
    --ks "$KEYSTORE" --ksAlias "${KS_ALIAS:-mytcam}" --ksPass "$KS_PASS" --ksKeyPass "${KS_KEY_PASS:-$KS_PASS}"
  echo "signed with release keystore"
else
  java -jar "$UAS" -a "$W/unsigned.apk" -o "$W/signed" --allowResign
  echo "signed with debug keystore (set KEYSTORE/KS_PASS/KS_ALIAS for a release-signed APK)"
fi
mkdir -p "$R/dist"; cp "$W/signed/"*.apk "$R/dist/mytcam-android-$V.apk"; echo "built dist/mytcam-android-$V.apk"
