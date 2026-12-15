# Joint Speaker: App Store listing

Everything App Store Connect asks for, ready to paste. No other company's
app names anywhere (App Store rule, and ours).

## App information

- **Name:** Joint Speaker
- **Subtitle (30 max):** Every phone, one speaker
- **Bundle ID:** com.udittmishra.jointspeaker
- **SKU:** jointspeaker-ios
- **Primary language:** English (U.S.)
- **Primary category:** Music
- **Secondary category:** Entertainment
- **Content rights:** the app does not contain, show or access third-party
  content. People stream their own sound, live, to their own phones.
- **Age rating:** answer "None" / "No" to every question → 4+.
  Unrestricted web access: No (the app only shows its own pages).

## Pricing and availability

- **Price:** Free
- **Availability:** all countries and regions
- **Apple silicon Mac and Apple Vision Pro:** off (screen broadcast is
  iPhone-only)

## App privacy

- **Privacy policy URL:** https://joint-speaker.vercel.app
- **Data collection:** Data Not Collected

## Version 1.0

**Promotional text (170 max)**

Turn every phone in the room into one big speaker. Start a party, friends scan a code, and every phone plays the same song at the same moment.

**Description**

Joint Speaker turns every phone in the room into one speaker.

Start a party on your iPhone and play music from any app. Friends scan your QR code or type a 4-letter code, and their phones play the same song at the same moment. They don't need to install anything: any phone with a web browser can join.

HOW IT WORKS
• Start a party. You get a 4-letter code and a QR code.
• Friends join on the same Wi-Fi, or on your iPhone's Personal Hotspot.
• Tap Start streaming, then play music in any app.
• Tap Sync, then Auto-sync. Your iPhone listens for a few seconds and lines every phone up.

ALSO
• Play a song file to the whole party with the Song tab.
• Your iPhone plays along, in step with everyone else.
• No accounts, no ads, no tracking. The party runs on your iPhone and your own Wi-Fi.

Joint Speaker needs an iPhone to host. Guests can use any phone, tablet or computer with a web browser.

**Keywords (100 max, no spaces after commas)**

party,speaker,sync,music,group,loud,boombox,multiroom,stereo,share,together,silent disco,dj,wifi

**Support URL:** https://joint-speaker.vercel.app/support
**Marketing URL:** (none)
**Copyright:** 2026 a2z open

**Screenshots (6.9-inch iPhone, 1320 × 2868):** build/appstore/shots/final,
in this order: 1-party, 2-join, 3-sync, 4-guest. Made from the real app
(scratchpad scripts: Simulator + compose.mjs).

## App Review information

- **Sign-in required:** No
- **Contact email:** jointspeaker@gmail.com
- **Contact name and phone:** the account holder's (App Store Connect needs
  a real phone number)

**Notes for the reviewer**

Joint Speaker plays the same music on several devices at the same moment. To test it you need this iPhone plus one more device (any phone, tablet or computer with a web browser) on the same Wi-Fi network.

1. On the iPhone, open Joint Speaker and tap "start a party". Allow Local Network when asked.
2. On the second device, scan the QR code with the camera, or open the address shown under "invite". It joins in the web browser; nothing to install.
3. On the iPhone, tap "start streaming", then "Start Broadcast" in the iOS sheet. Play music in any app. Both devices play it at the same moment.
4. Optional: tap "sync", then "auto-sync", with the devices close together.

Why the app uses these features:
• Screen broadcast: only the sound is used, to stream it live to the other devices on the local network. The picture is ignored and nothing is saved.
• Microphone: Auto-sync listens for a few seconds to measure each device's delay. While streaming, the host iPhone plays the party's sound in step with the other devices through the iOS voice-processing audio path, which needs the microphone on. Nothing is recorded or sent.
• Background audio: the host iPhone is the party's server and plays the party's sound. It has to keep running while the host switches to their music app, or every guest loses the music.
• Volume: while streaming, the app turns the iPhone's media volume down, so the music app's own sound (which is ahead of the party) does not echo over the in-sync copy. The volume is put back when streaming stops.
• Local network: the iPhone runs the party server and the other devices connect to it directly. No data leaves the local network.

There are no accounts, no sign-in and no in-app purchases.
