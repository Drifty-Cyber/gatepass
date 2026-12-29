# Gatepass

Gatepass is a website for selling event tickets and checking them at the door, even when the door has no internet.

It was built for events in Nigeria: money is in naira and payments go through Paystack.

**Status:** the code is complete but it is **not deployed yet**. There is no live website. You run it on your own computer by following this page. It is a portfolio project, and it is meant to be used with Paystack **test** keys.

## Contents

- [The problem it solves](#the-problem-it-solves)
- [Who uses it and what each person does](#who-uses-it-and-what-each-person-does)
- [What you can do with it](#what-you-can-do-with-it)
- [How it works](#how-it-works)
- [Words you will meet](#words-you-will-meet)
- [What you need first](#what-you-need-first)
- [Run it on your computer](#run-it-on-your-computer)
- [Try it](#try-it)
- [Settings](#settings)
- [Commands](#commands)
- [Tests](#tests)
- [What is in each folder](#what-is-in-each-folder)
- [Security](#security)
- [Putting it online](#putting-it-online)
- [The scheduled job on GitHub](#the-scheduled-job-on-github)
- [Troubleshooting](#troubleshooting)
- [What it does not do yet](#what-it-does-not-do-yet)
- [Licence](#licence)

## The problem it solves

Picture a concert. You are selling 200 seats, and at the door one person checks tickets. Four things can go wrong:

1. **Selling a seat twice.** Hundreds of people press "buy" in the same second, and you end up with more tickets than seats.
2. **Taking money and giving no ticket.** A buyer pays, then their phone dies before the page comes back.
3. **Fake or shared tickets.** Someone edits a ticket, or sends a screenshot of theirs to a friend.
4. **No signal at the door.** The venue's network dies and the queue stops moving.

Gatepass is built around these four.

| Problem | How Gatepass handles it | Proof in the tests |
|---|---|---|
| Overselling | The database checks the stock and takes it in one step, so two people cannot both get the last seat. An order is all or nothing, and the database has a second rule that rejects impossible totals. Tickets are held for 15 minutes while you pay | 60 buyers racing from separate processes for 20 seats never oversell ([ADR 0002](docs/adr/0002-inventory-reservations.md)) |
| Money taken, no ticket | Three routes lead to the same "confirm" step: the return page, a message from Paystack, and a scheduled check. That step asks Paystack whether the money really arrived. A late payment is given tickets if seats remain, or refunded | 15 processes confirming one payment issue tickets once ([ADR 0003](docs/adr/0003-payment-confirmation.md)) |
| Fake or duplicate tickets | Each QR code is signed with a secret key that belongs to one event. A ticket can be admitted only once | 16 scans of one ticket from 4 gates admit once, and tickets signed by the server pass the browser's checking code ([ADR 0004](docs/adr/0004-ticket-signing-and-scanning.md)) |
| No signal | The scanning phone keeps its own copy of the ticket list (fetching only what changed), decides by itself, and uploads later. Uploading twice is harmless. If two offline phones admit the same ticket, the organiser is told | 8 offline phones syncing one ticket give 1 admit and 7 conflicts ([ADR 0005](docs/adr/0005-offline-scanning.md)) |

## Who uses it and what each person does

There are four kinds of people. The **buyer** needs no account. The other three sign in with an account.

| Person | What they can do |
|---|---|
| **Buyer** | Open an event page, choose tickets, pay, and receive QR tickets |
| **Owner** (the organiser who created the event) | Everything a manager can, plus cancel the event, invite staff and remove staff |
| **Manager** (invited by the owner) | Add and delete ticket types, publish, see sales, orders, staff and double entries, and scan |
| **Scanner** (invited by the owner) | Scan tickets at the door. Cannot see sales, money or the order list |

### The organiser's journey

1. Creates an account and confirms their email with a 6-digit code.
2. Creates an event. It starts as a **draft**, which the public cannot see.
3. Adds ticket types, for example "Regular" and "VIP", each with a price and a number of seats. A price of 0 means free.
4. Presses **Publish** and shares the public page address.
5. Watches tickets sold, revenue and check-ins on the dashboard.
6. Invites door staff by email.

### The buyer's journey

1. Opens the event page.
2. Picks how many of each ticket, then types a name and email.
3. The tickets are **held** for 15 minutes.
4. Pays on Paystack's own page (or presses "Get free tickets").
5. Comes back and sees the QR codes. A link to them is also emailed.
6. Shows a QR code at the door.

### The door staff journey

1. Creates an account with the email address the organiser invited, and confirms it.
2. Opens the link in the invitation email to accept.
3. Opens the scanner, chooses the event and gives the phone a name such as "Gate A".
4. Points the camera at tickets. Green means admit, red means do not.
5. Keeps scanning if the network drops. Scans upload when it returns.

## What you can do with it

**Organisers**

- Sign up with an emailed code.
- Create events and ticket types, and publish them.
- Cancel an event. Everyone who paid is refunded in full and emailed, and all tickets stop working.
- Invite managers and scanners, revoke an invitation, and remove staff.
- See revenue, paid orders, held tickets, a searchable order list, and double entries.
- Watch a sold and checked-in counter that refreshes every 20 seconds.

**Buyers**

- Buy without an account.
- Pay with Paystack, or claim free tickets.
- See tickets on the order page and reopen them from the email.
- Release a hold if they change their mind.
- Get an automatic refund if the event is cancelled or a late payment cannot be honoured.

**Door staff**

- Scan with the camera, or paste a ticket code.
- Get an instant green or red answer.
- Carry on with no signal, and be warned about double entry.

## How it works

One program does everything: it draws the pages and it does the work behind them. It is built with Next.js and keeps its data in a PostgreSQL database.

What happens when someone buys a paid ticket:

1. The buyer presses the "Hold" button on the event page.
2. The server checks the form and checks that this person is not asking too often.
3. The database takes the seats only if enough are left, and creates an **order** that is held for 15 minutes.
4. The buyer's browser gets a private cookie. This cookie is the buyer's proof that the order is theirs.
5. The buyer presses "Pay". The server asks Paystack for a payment page and sends the buyer there.
6. After paying, Paystack sends the buyer back. The server does not trust that visit on its own. It asks Paystack directly whether the money arrived.
7. If it did, then in one all-or-nothing step the server marks the order paid, creates the tickets and writes down "email these tickets" as a job.
8. The email is sent right after. If sending fails, the job is tried again later.

```mermaid
flowchart LR
  buyer([Buyer]) --> app
  organiser([Organiser]) --> app
  phone([Gate phone<br/>scanner]) --> app
  paystack([Paystack]) -- signed webhooks --> app
  cron([GitHub Actions<br/>every 30 minutes]) -- bearer secret --> app

  app[Next.js 16 app<br/>pages, server actions,<br/>webhook, cron] --> pg[(PostgreSQL<br/>orders, tickets, jobs,<br/>sessions, rate limits)]
  app -- verify, refund --> paystack
```

Some design choices, and why:

- **Login tokens never reach the page's JavaScript.** Sign-ins, orders and scanner phones each use their own `httpOnly` cookie, so a malicious script cannot read them.
- **No separate queue server.** Emails, webhooks and refunds are rows in a `jobs` table, written together with the change that needs them, so work is not lost.
- **Buyers never wait for the schedule.** Expired holds go back on sale by their end time, and emails and refunds start right after the request. The 30 minute job is only a safety net, so a free database can sleep in between ([ADR 0007](docs/adr/0007-neon-and-github-schedule.md)).
- **The database is closed to browsers.** Only the server talks to it.
- **The database does the hard parts**, so the guarantees hold even if many copies of the app run at once ([ADR 0006](docs/adr/0006-nextjs-backend-on-postgres.md)).
- **Scanner phones** get a key that can only scan one event, and work offline using storage inside the browser.

There is no public JSON API. The only addresses meant for outside programs are `/api/webhooks/paystack` (signature checked) and `/api/cron/tick` (secret checked).

**Built with:** Next.js 16 (React 19, TypeScript, Tailwind), PostgreSQL 17, `pg`, Zod, Vitest, GitHub Actions. It can be hosted on Vercel and Neon, or with Docker Compose and Caddy.

## Words you will meet

| Word | Meaning |
|---|---|
| **Terminal** | A window where you type commands. On Windows use PowerShell |
| **Repository (repo)** | The project's folder and its history, stored with Git |
| **Database** | A program that stores data in tables. Here it is PostgreSQL ("Postgres") |
| **Migration** | A file that creates or changes database tables |
| **Seed** | Filling the database with made-up demo data |
| **Environment variable** | A named setting given to a program, such as a password. On your computer they are kept in the file `.env.local` |
| **Server** | The part of the program that runs on a computer you control, not in the visitor's browser |
| **localhost** | Your own computer, seen from your own browser |
| **Port** | A numbered door on a computer. This app uses 3104 |
| **API** | Addresses that programs, not people, call |
| **Webhook** | A message another service sends to your app, for example "this payment succeeded" |
| **Cron** | A timer that runs a task on a schedule |
| **Cookie** | A small piece of data the browser keeps and sends back. `httpOnly` means page scripts cannot read it |
| **Rate limit** | A cap on how often something may be tried |
| **SMTP** | The standard way programs send email |
| **HTTPS** | The secure, padlocked kind of web address |
| **Docker** | A tool that runs programs in ready-made boxes |
| **ADR** | A short note that records why a design decision was made. They are in `docs/adr` |
| **Deploy** | Put the app on a computer on the internet so others can use it |

## What you need first

Open PowerShell (press the Windows key, type `powershell`, press Enter). Install each tool, then **close and reopen PowerShell** and run the check.

| Tool | Why | Check | Version |
|---|---|---|---|
| [Git](https://git-scm.com/download/win) | Downloads the project | `git --version` | Any recent one. Install to the default folder, because one test looks for Git Bash there |
| [Node.js](https://nodejs.org) | Runs the app. It includes `npm`, which installs the code the app depends on | `node --version` | 24 (what CI and Docker use) |
| [PostgreSQL](https://www.postgresql.org/download/windows/) | The database | `& "C:\Program Files\PostgreSQL\17\bin\psql.exe" --version` | 17 |

While installing PostgreSQL you are asked to set a password for the user `postgres`. Write it down. Use only letters and numbers, because it goes inside a web-style address where symbols need special treatment. Keep the port as `5432`.

**Prefer Docker?** If you already have Docker Desktop running, you can skip installing PostgreSQL. This starts a database that only your computer can reach. Replace `YOUR_DB_PASSWORD` with your own:

```powershell
docker run --name gatepass-db -e POSTGRES_PASSWORD=YOUR_DB_PASSWORD -p 127.0.0.1:5432:5432 -d postgres:17
```

You also need an internet connection to download packages and fonts.

## Run it on your computer

Commands starting with `npm.cmd` are the same as `npm`. The `.cmd` form avoids common PowerShell problems. On macOS or Linux, type `npm` instead.

**1. Download the project.** Run this in any folder where you keep code.

```powershell
git clone https://github.com/Drifty-Cyber/gatepass.git
```

You should see "Cloning into 'gatepass'...". If GitHub asks you to sign in, use an account that can see the repository.

**2. Go into the project folder.** Every later command is run from here.

```powershell
cd gatepass
```

**3. Install the packages.** This downloads the code the app is built on.

```powershell
npm.cmd ci
```

It takes a while and ends with a line like "added ... packages".

**4. Create the database.** Type your PostgreSQL password when asked. Nothing is printed if it works.

```powershell
& "C:\Program Files\PostgreSQL\17\bin\createdb.exe" -h 127.0.0.1 -U postgres gatepass_next
```

If you used Docker, run this instead:

```powershell
docker exec gatepass-db createdb -U postgres gatepass_next
```

On macOS or Linux: `createdb gatepass_next`.

**5. Create your settings file.** This copies the example. Skip it if you already have `.env.local`, because it would overwrite it.

```powershell
Copy-Item .env.example .env.local
```

On macOS or Linux: `cp .env.example .env.local`.

**6. Make your two secrets.**

```powershell
npm.cmd run keys
```

You should see two lines, starting `APP_KEY=` and `CRON_SECRET=`. They are printed only, not saved, so copy them now.

**7. Edit the settings file.**

```powershell
notepad .env.local
```

- Paste the two secret values after `APP_KEY=` and `CRON_SECRET=`.
- Put your database password into the address, like this:

```
DATABASE_URL=postgres://postgres:YOUR_DB_PASSWORD@127.0.0.1:5432/gatepass_next
```

Save and close. Leave everything else as it is. This file is private: Git is set to ignore it, and you should never share it.

**8. Create the tables.**

```powershell
npm.cmd run db:migrate
```

You should see `applied 0001_core.sql` and `1 migration(s) applied.`

**9. Add demo data.**

```powershell
npm.cmd run db:seed
```

You should see a demo organiser email, a password, and the address of a demo event called Lagos Tech Fest. **Copy the password.** Running the command again gives a new password.

**10. Start the app.**

```powershell
npm.cmd run dev -- --port 3104
```

Wait until it says it is ready. Leave this terminal open: the app runs as long as it does. To stop it, press `Ctrl+C`.

**11. Open it.** In your browser, go to <http://localhost:3104>. You should see the Gatepass front page.

Apart from the database, this is the only program you need to keep running.

**Where do emails go?** With no mail server set, the app does not send email. It writes each one as a text file in a folder called `.mail` inside the project. To read the newest one, open a second terminal in the project folder:

```powershell
Get-ChildItem .mail | Sort-Object Name | Select-Object -Last 1 | Get-Content
```

## Try it

### Get a free ticket

1. Open <http://localhost:3104/e/lagos-tech-fest-demo>.
2. Choose 1 "Community" ticket, type any name and email, and press **Hold 1 ticket**.
3. Press **Get free tickets**. The page says "You're going!" and shows a QR code.

"Regular" and "VIP" cost money. Until you add a Paystack test key, checkout for them is unavailable.

### Look at the organiser's side

1. Open <http://localhost:3104/login?next=/dashboard>. (Without `?next=/dashboard`, signing in takes you to the scanner.)
2. Sign in as `organiser@gatepass.test` with the password from step 9.
3. Open **Lagos Tech Fest**. You should see 1 ticket sold and your order in the list.

### Scan the ticket

1. While signed in, open <http://localhost:3104/scan>.
2. Choose the event, name the device `Gate A`, and press **Start scanning**.
3. Allow the camera.
4. Take a photo of your ticket's QR code with a phone, and hold the photo up to the computer's camera. You should see a green **Admit**.
5. Show it again after a few seconds. You should see a red **Already used**.

The scanner also has a box where you can paste a ticket code, if you have one as text.

### Create your own event and invite staff

1. Sign out, then open <http://localhost:3104/register>. Use a password of at least 10 characters with letters and numbers.
2. Read the 6-digit code from the newest file in `.mail` and type it in. It lasts 15 minutes.
3. Press **New event**, fill it in and press **Create draft**.
4. Add a ticket type, then press **Publish**, then **View public page**.
5. Go back to your event's dashboard page. Under **Staff**, invite a second email address as a Scanner. The invitation appears in `.mail` and lasts 7 days.
6. Sign out, register an account with that second address, confirm it, then open the link from the invitation email.

### Try a paid ticket (optional)

1. Create a Paystack account and copy your **test** secret key (it starts with `sk_test_`).
2. Add it after `PAYSTACK_SECRET_KEY=` in `.env.local`, then stop the app and start it again.
3. Buy a "Regular" ticket and pay with Paystack's test card `4084 0840 8408 4081`, any future expiry date, CVV `408`, OTP `123456`. No real money moves.

Paystack cannot send webhooks to your computer, but the app still confirms the payment when you are sent back.

### Run the scheduled work by hand

Online, a timer calls the app. On your computer nothing does, so call it yourself from a second terminal. Replace `YOUR_CRON_SECRET` with the value in `.env.local`:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3104/api/cron/tick -Headers @{ Authorization = "Bearer YOUR_CRON_SECRET" }
```

You should see a short report with entries such as `expired` and `jobs`. On macOS or Linux:

```sh
curl -X POST -H "Authorization: Bearer YOUR_CRON_SECRET" http://localhost:3104/api/cron/tick
```

There is also a script for recording a demo video: [docs/DEMO.md](docs/DEMO.md).

## Settings

On your computer these go in `.env.local`. Online, they are set in the hosting service. All are read on the server.

| Name | What it is | Needed? | Default or example | How to get it |
|---|---|---|---|---|
| `DATABASE_URL` | Address of the database, including its password | Yes | `postgres://postgres:YOUR_DB_PASSWORD@127.0.0.1:5432/gatepass_next` | Your PostgreSQL, or your database host |
| `DATABASE_MIGRATION_URL` | A direct address used only by `db:migrate` | No, leave empty locally | empty | Neon: the address with pooling off |
| `DATABASE_SCHEMA` | Named area of the database that holds the tables. Cannot be `public` | No | `gatepass` | Choose a lower-case name |
| `DATABASE_CA_CERT` | Certificate to check a database that signs its own | No | empty | Only for hosts such as Supabase |
| `DATABASE_POOL_MAX` | How many database connections one server opens, 1 to 50 | No | `5` | Leave it |
| `DATABASE_TLS` | `off` turns off encryption to a database on a private network | No | not set | The Docker setup sets it |
| `APP_KEY` | 32 random bytes that lock away ticket signing keys and order links | Yes | empty | `npm run keys`. Back it up. If lost, issued tickets cannot be read |
| `APP_URL` | The site's address, used in emails and payments | Yes in production | `http://localhost:3104` | Your domain, with no path |
| `CRON_SECRET` | Password for the scheduled call. At least 32 characters | Yes, for the scheduled call | empty | `npm run keys` |
| `TRUSTED_PROXY_HOPS` | How many of your own forwarding servers sit in front of the app | Yes in production outside Vercel | empty | `1` behind the included Caddy |
| `PAYSTACK_SECRET_KEY` | Key that lets the app take payments | No. Without it only free tickets work | empty | Paystack dashboard, Settings, API Keys. Live keys are refused outside production |
| `PAYSTACK_WEBHOOK_IPS` | Only accept webhooks from these addresses, separated by commas | No | empty | Paystack's documentation |
| `PAYSTACK_BASE_URL` | Address of Paystack's service | No, leave unset | `https://api.paystack.co` | For testing only |
| `SMTP_URL` | Mail server address with its login | Yes in production | empty (mail goes to `.mail`) | Your mail provider: `smtps://USER:PASSWORD@HOST:465` |
| `MAIL_FROM` | The sender shown on emails | No | `Gatepass <tickets@example.com>` in the example file | Your own address |
| `SUPABASE_URL` | Optional instant counter | No | empty | See [the Supabase guide](docs/deploy-vercel-supabase.md). All four `SUPABASE_*` are needed together |
| `SUPABASE_PUBLISHABLE_KEY` | Same | No | empty | Supabase API Keys |
| `SUPABASE_SECRET_KEY` | Same | No | empty | Supabase API Keys |
| `SUPABASE_JWT_SIGNING_KEY` | Same | No | empty | `npm run keys -- --supabase` |

Other names you may see:

| Name | Where | What it is |
|---|---|---|
| `TEST_DATABASE_URL` | Tests | Which database the tests use. Its name must end in `_test` |
| `TEST_SCHEMA_PREFIX` | Tests | Optional start of the test schema names |
| `WEB_DOMAIN`, `ACME_EMAIL`, `DB_PASSWORD` | `infra/.env` | Domain, certificate contact email and database password for the Docker setup |
| `GATEPASS_CRON_SECRET`, `GATEPASS_APP_URL` | GitHub | See [the scheduled job](#the-scheduled-job-on-github) |
| `NODE_ENV`, `VERCEL`, `VERCEL_ENV` | Set automatically | Tell the app where it is running. Do not set them yourself |

## Commands

Run these in the project folder. `npm.cmd` on Windows, `npm` elsewhere.

| Command | What it does |
|---|---|
| `npm.cmd run dev -- --port 3104` | Starts the app for development. It reloads when you change code |
| `npm.cmd run build` | Builds the fast, production version. It needs no secrets |
| `npm.cmd start` | Runs the built version. Production rules then apply, so it needs `SMTP_URL`, `APP_URL` and `TRUSTED_PROXY_HOPS` |
| `npm.cmd test` | Runs all tests. Needs a test database |
| `npm.cmd run test:unit` | Runs only the tests that need no database |
| `npm.cmd run lint` | Looks for mistakes and bad habits in the code |
| `npm.cmd run typecheck` | Checks that the TypeScript types fit together. On a fresh clone run `npx.cmd next typegen` first |
| `npm.cmd run db:migrate` | Creates or updates the database tables. It only moves forward |
| `npm.cmd run db:seed` | Adds the demo organiser and event. Refuses any database that is not on your computer |
| `npm.cmd run keys` | Prints new secrets. Saves nothing |

## Tests

Tests are programs that check the app still behaves.

**Quick tests, no database.** They cover offline scanning decisions, the phone's stored ticket list, checking QR codes, and the front page's demo.

```powershell
npm.cmd run test:unit
```

**All tests.** These need a second, empty database. **The tests erase the tables in it**, so never point them at real data. They refuse any database whose name does not end in `_test`.

Create it:

```powershell
& "C:\Program Files\PostgreSQL\17\bin\createdb.exe" -h 127.0.0.1 -U postgres gatepass_next_test
```

With Docker, use `docker exec gatepass-db createdb -U postgres gatepass_next_test` instead.

Tell the tests where it is, then run them, in the same terminal:

```powershell
$env:TEST_DATABASE_URL = "postgres://postgres:YOUR_DB_PASSWORD@127.0.0.1:5432/gatepass_next_test"
npm.cmd test
```

On macOS or Linux: `TEST_DATABASE_URL=postgres://... npm test`.

They cover accounts, events, staff, checkout, payments and webhooks, jobs, scanning, offline sync, security protections, the scheduled GitHub job, and races between separate processes on real PostgreSQL. The tests never call the real Paystack.

On GitHub, every push to `main` and every pull request also runs a dependency audit, lint, type checks, the tests, the production build and a Docker image build.

## What is in each folder

```
gatepass/
  .github/workflows/   Automatic checks (ci.yml) and the scheduled call (cron.yml)
  docs/                Guides, security notes and design decisions (adr/)
  infra/               Docker Compose setup for running on one server
  migrations/          The database tables, as SQL
  public/              Icon and the offline helper for the scanner (sw.js)
  scripts/             The keys, migrate and seed commands
  src/
    app/               Pages and the addresses the app answers
    components/        Pieces of screen used on several pages
    lib/               Shared helpers, including offline scanning
    server/            The real work: accounts, events, checkout, payments,
                       scanning, jobs, mail, database
  supabase/            Optional setup if you use Supabase instead of Neon
  tests/               Tests that use a real database
  Dockerfile           Recipe for a Docker image of the app
  vercel.json          A once-a-day backup timer for Vercel
  PLAN.md              The original plan. It may describe things that have since changed
```

## Security

How it protects people, in plain words:

- **Passwords** are stored scrambled with scrypt, never as typed. In production, passwords known from data leaks are refused (only the first 5 characters of a scrambled form are sent to the checking service).
- **Guessing is limited.** Sign-in, sign-up, email codes, checkout and scanning all have limits. A code allows 5 wrong tries and expires after 15 minutes.
- **Permissions are checked on each action.** A stranger asking for someone else's event or order is told it does not exist.
- **Tickets are signed**, so an edited one is rejected.
- **Payments are checked with Paystack** before any ticket is issued. A wrong amount is flagged for a person to review.
- **Webhooks must carry Paystack's signature.**
- **Scanner phones** can only scan one event, can be revoked, and stop working 12 hours after it ends.
- **Database commands** keep user input separate from the command itself, which blocks SQL injection.
- **The tables are locked down.** They live in their own schema, browser roles have no access, and row level security is on.
- **Live keys are refused** outside production.

The full list, with the test behind each protection, is in [docs/SECURITY.md](docs/SECURITY.md).

**Known risks that are still open:**

- The content security policy allows inline scripts, because Next.js needs them.
- Sign-up reveals whether an email already has an account.
- Bots can hold seats without paying, within the limits. A CAPTCHA or waiting room is not built.
- Anyone who can change the GitHub repository can use the cron secret. It only triggers work that is safe to repeat.
- On a free database plan, heavy traffic can use up the monthly hours, and then the app is down until next month.
- Public event pages are cached, not rate limited. Use your host's firewall against floods.
- An organiser's order search stays in the address bar, so in browser history and server logs.
- Offline scans are lost if that staff member is removed, or if the phone stays offline more than 12 hours after the event.
- Offline phones learn about removals and new sales only when they reconnect.
- Ticket signing keys cannot yet be changed (rotated).
- Camera and offline scanning have **not been tested on a real phone over HTTPS**.

## Putting it online

Nothing is deployed yet. Two ways are prepared.

**Vercel and Neon (free plans).** Follow [docs/deploy-vercel-neon.md](docs/deploy-vercel-neon.md). In short:

1. Create a Neon database.
2. Make new secrets with `npm run keys`. Do not reuse your local ones.
3. Create the tables with `npm run db:migrate` against that database.
4. Import the repository into Vercel and add the settings there.
5. Set up the [scheduled job](#the-scheduled-job-on-github).
6. In Paystack (test mode), set the webhook address to `https://<your-app>/api/webhooks/paystack`.
7. Work through the [checklist](docs/deploy-vercel-neon.md#7-check-before-sharing-the-link), including a real phone test.

Vercel also calls the app once a day as a backup, using the timer in `vercel.json`.

**One server with Docker.** Follow [docs/DEPLOY.md](docs/DEPLOY.md). It runs the app, the database, a timer every minute, and Caddy for HTTPS.

Supabase can replace Neon: see [docs/deploy-vercel-supabase.md](docs/deploy-vercel-supabase.md).

## The scheduled job on GitHub

Some tidying must happen even when nobody is using the site: retrying an email or refund that failed, checking payments whose buyer left, and clearing old records. The file [`.github/workflows/cron.yml`](.github/workflows/cron.yml) asks GitHub to call your app every 30 minutes to do this.

GitHub needs to be told two things. In the repository on GitHub, open **Settings**, then **Secrets and variables**, then **Actions**.

| Which tab | Name | Put in it |
|---|---|---|
| **Secrets** | `GATEPASS_CRON_SECRET` | Exactly the same value as `CRON_SECRET` on your host |
| **Variables** | `GATEPASS_APP_URL` | Your site's address, such as `https://<your-app>`. It must start with `https://` and have nothing after the domain |

The first is hidden once saved because it is a password. The second is just an address.

- Until both are set, the job does nothing and does not fail.
- To test, open **Actions**, then **Scheduled tick**, then **Run workflow**. Look for "Tick done."
- GitHub runs schedules only from the default branch (`main`). Runs can be late or skipped.
- In a public repository, GitHub switches schedules off after 60 days with no activity. Turn it back on in the Actions tab.
- In a private repository the runs use your free Actions minutes, about 1,460 a month.
- On Neon's free plan each call keeps the database awake for several minutes. The [deployment guide](docs/deploy-vercel-neon.md#the-compute-budget) explains the numbers and how to run it hourly instead.

## Troubleshooting

| Problem | Why | Fix |
|---|---|---|
| "running scripts is disabled on this system" | PowerShell is blocking `npm` | Type `npm.cmd` instead |
| `createdb` or `psql` is not recognised | Windows does not know where they are | Use the full path shown in the steps above |
| "password authentication failed" | Wrong database password in `DATABASE_URL` | Correct it in `.env.local` |
| `ECONNREFUSED` | The database is not running | Start PostgreSQL (in Windows Services), or `docker start gatepass-db` |
| `database "gatepass_next" does not exist` | Step 4 was skipped | Create the database |
| "DATABASE_URL is not set. See .env.example." (or `APP_KEY`) | Missing setting, or wrong folder | Check `.env.local` is in the project folder and filled in |
| "APP_KEY must be 32 bytes encoded as base64." | The key was mistyped or cut off | Paste the whole value from `npm run keys` |
| "relation ... does not exist" | Tables were not created | `npm.cmd run db:migrate` |
| "Refusing to seed demo data anywhere but a local database." | `DATABASE_URL` points elsewhere | Seed only a database on your computer |
| Port 3104 is already in use | The app is already running | Stop the other one with `Ctrl+C` |
| "Paid tickets are unavailable" | No Paystack test key, or a live key | Add an `sk_test_` key and restart |
| No email arrived | Local mail is not sent | Read the files in `.mail` |
| "Confirm your email address first." | The account is not verified | Enter the code at <http://localhost:3104/verify-email> |
| "That code has expired. Request a new one." | Codes last 15 minutes | Press **Send a new code** |
| "Too many attempts..." | A rate limit | Wait, then try again |
| "You already have tickets on hold for this event." | Two unpaid orders are open for that email | Pay or release one, or wait for it to expire |
| "This order is not linked to this browser." | Different browser or cleared cookies | Use the button in the tickets email |
| "This invitation was sent to a different email address." | Signed in as someone else | Sign in with the invited address |
| "Only published events can be scanned." | The event is a draft or cancelled | Publish a draft |
| "Camera blocked or unavailable." | No permission or no camera | Allow the camera. Online the site needs `https` |
| "Tests only run against a database named *_test." | Test address points at another database | Use a database ending in `_test` |
| "SMTP_URL is not set" or "TRUSTED_PROXY_HOPS is not set" | You ran the production version | Set them, or use `npm.cmd run dev` |
| GitHub job says "status 401" | The two cron secrets differ | Make them the same (redeploy after changing the host's) |
| GitHub job says "Skipped" | A GitHub setting is missing | Add both |

## What it does not do yet

- **Refunds need money in the Paystack balance.** If it is too low, a refund is tried 6 times and then shown as failed on the event page. Top up the balance and press "Try refunds again" ([ADR 0008](docs/adr/0008-cancelling-an-event.md)).
- Refunds for a big event take a while. The first few hundred start at once, and the 30 minute job works through the rest.
- A payment that arrived with the wrong amount is not refunded automatically. A person must check it in Paystack.
- No screen to edit an event or a ticket type after creating it, or to delete a draft event.
- The dashboard form cannot set ticket descriptions, sale start and end dates, or the per-order limit (it is 10).
- No forgotten password reset.
- No public list of upcoming events. Buyers need the event's address.
- The dashboard and scanner show only your 20 latest events, and the order list shows 25 orders.
- Not deployed, and not tested on a real phone.

The first version had a separate Laravel API. The last commit that contains it is `6305921`. Today it is a single Next.js app ([ADR 0006](docs/adr/0006-nextjs-backend-on-postgres.md)).

## Licence

The repository has no licence file, so no permission to reuse the code has been given.
