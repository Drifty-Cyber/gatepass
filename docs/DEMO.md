# Demo video script (about 4 minutes)

Record on the deployed site with a phone beside the laptop. Use Paystack test mode and test card `4084 0840 8408 4081` (any future expiry, CVV 408, OTP 123456).

1. **Organiser (40s).** Sign up at `/register`, enter the emailed code. Create "Gatepass Launch Party", add Regular (₦5,000, 50 seats) and VIP (₦20,000, 5 seats), publish. Point out: drafts are private, publishing needs a ticket type.
2. **Buyer (60s).** Open the public page in a private window. Buy 2 Regular. Show the 15-minute hold, pay with the Paystack test card, land on "You're going!" with QR codes. Show the tickets email and its link.
3. **Live dashboard (20s).** Back on the organiser dashboard: sold count and revenue updated without refreshing.
4. **Gate, online (40s).** On the phone: `/scan`, set up "Gate A". Scan ticket 1: green "Admit". Scan it again: red "Already used at 19:42 by Gate A". The laptop's "Checked in" counter moves live.
5. **Gate, offline (50s).** Airplane mode on. Scan ticket 2: green "Admit · Offline, will upload later", status bar shows "1 waiting to upload". Show a screenshot of an edited QR code being rejected offline ("Not valid"). Airplane mode off: queue uploads, dashboard updates.
6. **The engineering (30s).** Show the GitHub Actions run (130 API tests, concurrency races, Docker builds) and the k6 result: 500 buyers, 100 seats, exactly 100 sold. Mention ADRs 0002 to 0005.

Keep the browser zoomed so text is readable at 1080p. No real personal data on screen.
