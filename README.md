# 聖誕交換禮物

## Run the event server

Requires Node.js 18 or later. From the repository directory, run:

```sh
npm start
```

Open `http://localhost:3000` to create an event. The organizer shares the generated participant link; each of the 16 participants opens it on their own phone and submits their name, wanted gift, gift name, and Zhuyin clue. The suggested gift budget is NT$799 or less; this is guidance only, not a submission limit. When all 16 have submitted, the organizer can start the draw and run the gift pickup flow.

The server stores event data in `data/events.json` (override the path with `DATA_FILE`). Keep this file private and use persistent storage when deploying; the organizer token is kept in that organizer browser's local storage. Events expire after 30 days, and the server allows at most 500 active events with a one-minute per-IP event-creation limit. Participants can read event status but server APIs do not expose gift names or assignment mappings until the organizer reveals a pickup.

Deploy the Node server on a host reachable by participants and use HTTPS. The organizer must open the deployed page to create an event and share its generated URL. This lightweight server is intended for a small private event; it does not provide user accounts, backups, or protection against a compromised server. A participant link is a shared invitation, not an identity check.
