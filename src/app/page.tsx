import type { Metadata } from "next";
import { Anybody, Familjen_Grotesk } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";
import { SAMPLE_TICKETS, sampleCode } from "@/lib/gate-sim";
import { readSession } from "@/lib/session";
import { GateDemo } from "./_landing/gate-demo";
import styles from "./_landing/landing.module.css";
import { Qr } from "./_landing/qr";
import { qrShape } from "./_landing/qr-shape";
import { Screen } from "./_landing/screen";
import dashboardDark from "./_landing/screens/dashboard-dark.webp";
import dashboardLight from "./_landing/screens/dashboard-light.webp";
import eventDark from "./_landing/screens/event-dark.webp";
import eventLight from "./_landing/screens/event-light.webp";
import scanDark from "./_landing/screens/scan-dark.webp";
import scanLight from "./_landing/screens/scan-light.webp";
import ticketDark from "./_landing/screens/ticket-dark.webp";
import ticketLight from "./_landing/screens/ticket-light.webp";

const poster = Anybody({ subsets: ["latin"], axes: ["wdth"], variable: "--font-poster" });
const text = Familjen_Grotesk({ subsets: ["latin"], variable: "--font-text" });

const REPO = "https://github.com/Drifty-Cyber/gatepass";
const DESCRIPTION = "Sell event tickets through Paystack, send each buyer a signed QR code, and keep scanning at the gate when the network drops.";

export const metadata: Metadata = {
  title: "Gatepass: event tickets that scan without signal",
  description: DESCRIPTION,
  openGraph: { title: "The gate doesn't wait for signal", description: DESCRIPTION, siteName: "Gatepass", type: "website", locale: "en_NG" },
  twitter: { card: "summary_large_image" },
};

const PROBLEMS = [
  {
    title: "Sold twice",
    body: "Hundreds of people tap buy in the same second. Gatepass checks the stock and takes it in one database statement, and the database refuses to hold more sales than seats.",
    proof: "In the tests, 60 buyers in 20 separate processes race for 20 tickets. It never oversells.",
    adr: "0002-inventory-reservations",
    link: "How stock is held",
  },
  {
    title: "Paid, no ticket",
    body: "The buyer closes the tab before the payment page returns. So three paths lead to the same step: the return page, Paystack's webhook and a scheduled check. That step asks Paystack if the money arrived, checks the amount, and issues the tickets once.",
    proof: "In the tests, 15 processes confirm the same payment. One set of tickets comes out.",
    adr: "0003-payment-confirmation",
    link: "How payments are confirmed",
  },
  {
    title: "Fake tickets",
    body: "Every QR code is signed with a key that belongs to one event. The phone carries only the public half of that key, so it can spot an edited code with no network, and it cannot make a new one.",
    proof: "In the tests, 16 scans of one ticket arrive together from 4 gates. One gets in.",
    adr: "0004-ticket-signing-and-scanning",
    link: "How tickets are signed",
  },
  {
    title: "No signal",
    body: "The phone keeps the guest list, decides by itself, and uploads its scans when the network returns.",
    limit: "The limit: two phones that are both offline can each admit the same ticket. No offline design can prevent that. When both have synced, Gatepass shows the organiser which ticket, which phones and what time.",
    adr: "0005-offline-scanning",
    link: "How offline scanning works",
  },
];

export default function Home() {
  const codes = Object.fromEntries(SAMPLE_TICKETS.map(({ id }) => [id, qrShape(sampleCode(id))]));

  return (
    <div className={`${styles.page} ${poster.variable} ${text.variable}`}>
      <header className={styles.header}>
        <Link href="/" className={styles.wordmark}>
          Gatepass
        </Link>
        <nav aria-label="Main" className={styles.nav}>
          <a href="#gate">Try the gate</a>
          <a href="#problems">How it works</a>
          <a href={REPO} className={styles.codeLink}>
            GitHub
          </a>
          <Suspense fallback={<Link href="/login">Sign in</Link>}>
            <SessionLink />
          </Suspense>
        </nav>
      </header>

      <main>
        <section className={styles.hero}>
          <div className={styles.ticket}>
            <div className={styles.ticketMain}>
              <h1 className={styles.bill}>
                <span>The gate</span> <span>doesn&apos;t wait</span> <span>for signal</span>
              </h1>
              <div className={styles.pitch}>
                <p>{DESCRIPTION}</p>
                <Suspense fallback={<SignedOutActions />}>
                  <Actions />
                </Suspense>
              </div>
              <dl className={styles.fields}>
                <div>
                  <dt>Pay</dt>
                  <dd>Paystack, test mode</dd>
                </div>
                <div>
                  <dt>Hold</dt>
                  <dd>15 minutes</dd>
                </div>
                <div>
                  <dt>Entry</dt>
                  <dd>One scan per ticket</dd>
                </div>
                <div>
                  <dt>Gate</dt>
                  <dd>Online or offline</dd>
                </div>
              </dl>
            </div>
            <div className={styles.stub}>
              <p className={styles.admit}>Admit one</p>
              <div className={styles.stubCode}>
                <Qr shape={qrShape(sampleCode("hero"))} />
              </div>
              <p className={styles.sampleNote}>Sample. Not a valid ticket.</p>
            </div>
          </div>
        </section>

        <section id="gate" className={styles.gate} aria-labelledby="gate-title">
          <div className={styles.wrap}>
            <h2 id="gate-title">You&apos;re on the gate tonight</h2>
            <p className={styles.lead}>This is a simulation with made-up tickets. It runs in your browser and sends nothing.</p>
            <GateDemo codes={codes} />
          </div>
        </section>

        <section className={styles.screens} aria-labelledby="screens-title">
          <div className={styles.wrap}>
            <h2 id="screens-title">One event, four screens</h2>
            <p className={styles.lead}>These are real screens from the app. The event and the people are made up.</p>
            <div className={styles.screenGrid}>
              <Screen
                wide
                light={dashboardLight}
                dark={dashboardDark}
                sizes="(min-width: 1240px) 1160px, 94vw"
                alt="Organiser dashboard for Lagoon Sessions: 232 of 300 tickets sold, 96 checked in, and sales for each ticket type."
                caption="The organiser watches sales and check-ins."
              />
              <Screen
                light={eventLight}
                dark={eventDark}
                sizes="(min-width: 700px) 30vw, 78vw"
                alt="Event page on a phone with three ticket types. Early bird is sold out and VIP shows only 13 left."
                caption="The buyer picks tickets. No account needed."
              />
              <Screen
                light={ticketLight}
                dark={ticketDark}
                sizes="(min-width: 700px) 30vw, 78vw"
                alt="Order page on a phone with the heading You're going and a QR code for each ticket."
                caption="Each ticket gets its own signed code."
              />
              <Screen
                light={scanLight}
                dark={scanDark}
                sizes="(min-width: 700px) 30vw, 78vw"
                alt="Scanner on a phone showing Admit in green, with the status Offline and 1 scan waiting to upload."
                caption="The gate scans it with the network off."
              />
            </div>
          </div>
        </section>

        <section id="problems" className={styles.problems} aria-labelledby="problems-title">
          <div className={styles.wrap}>
            <h2 id="problems-title">Four ways a ticket goes wrong</h2>
            {PROBLEMS.map((problem) => (
              <article key={problem.title} className={styles.problem}>
                <h3>{problem.title}</h3>
                <div>
                  <p>{problem.body}</p>
                  {problem.proof && <p>{problem.proof}</p>}
                  {problem.limit && <p className={styles.limit}>{problem.limit}</p>}
                  <a href={`${REPO}/blob/main/docs/adr/${problem.adr}.md`}>{problem.link}</a>
                </div>
              </article>
            ))}
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <div className={styles.back}>
          <h2>Conditions of entry</h2>
          <ul>
            <li>Gatepass is a portfolio project. Paystack runs in test mode, so no real money moves.</li>
            <li>It is one Next.js app on PostgreSQL, written in TypeScript. There is no separate API or queue server.</li>
            <li>The code, the tests and the reasons behind each decision are public.</li>
          </ul>
          <div className={styles.actions}>
            <a href={REPO} className={styles.primary}>
              Read the code on GitHub
            </a>
            <Suspense fallback={<Link href="/register" className={styles.secondary}>Create an event</Link>}>
              <FooterAction />
            </Suspense>
          </div>
        </div>
      </footer>
    </div>
  );
}

/*
 * The page is static except for these three. They only look for the session
 * cookie, without a database call; the dashboard checks that it is still valid.
 */
async function SessionLink() {
  return (await readSession()) ? <Link href="/dashboard">Open dashboard</Link> : <Link href="/login">Sign in</Link>;
}

async function Actions() {
  if (!(await readSession())) return <SignedOutActions />;
  return (
    <div className={styles.actions}>
      <Link href="/dashboard" className={styles.primary}>
        Open dashboard
      </Link>
    </div>
  );
}

async function FooterAction() {
  const signedIn = Boolean(await readSession());
  return (
    <Link href={signedIn ? "/dashboard" : "/register"} className={styles.secondary}>
      {signedIn ? "Open dashboard" : "Create an event"}
    </Link>
  );
}

function SignedOutActions() {
  return (
    <div className={styles.actions}>
      <Link href="/register" className={styles.primary}>
        Create an event
      </Link>
      <Link href="/login" className={styles.secondary}>
        Sign in
      </Link>
    </div>
  );
}
