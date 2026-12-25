"use client";

import { useReducer } from "react";
import { initialSim, SAMPLE_TICKETS, simulate, type SimResult, type Step } from "@/lib/gate-sim";
import styles from "./landing.module.css";
import { Qr, type QrShape } from "./qr";

const STEPS: { step: Step; label: string }[] = [
  { step: "admit", label: "Scan Ada's ticket." },
  { step: "repeat", label: "Scan it again." },
  { step: "offline", label: "Turn the signal off." },
  { step: "admitOffline", label: "Scan Tunde's ticket." },
  { step: "sync", label: "Turn the signal back on." },
];

/** Runs only in the browser on sample data (src/lib/gate-sim.ts). Makes no requests. */
export function GateDemo({ codes }: { codes: Record<string, QrShape> }) {
  const [state, dispatch] = useReducer(simulate, initialSim);
  const next = STEPS.find(({ step }) => !state.done[step]);

  return (
    <div className={styles.demo}>
      <ol className={styles.steps}>
        {STEPS.map(({ step, label }) => (
          <li key={step} data-done={state.done[step]} aria-current={next?.step === step ? "step" : undefined}>
            {label}
            {state.done[step] && <span className="sr-only"> Done.</span>}
          </li>
        ))}
      </ol>

      <div className={styles.queue} role="group" aria-label="Sample tickets">
        {SAMPLE_TICKETS.map((ticket) => (
          <button
            key={ticket.id}
            type="button"
            className={styles.sample}
            data-torn={state.usedOnPhone.includes(ticket.id)}
            onClick={() => dispatch({ type: "scan", id: ticket.id })}
          >
            <span className={styles.sampleMain}>
              <span className={styles.sampleType}>{ticket.type}</span>
              <span className={styles.sampleName}>{ticket.holder}</span>
              <span className={styles.sampleAction}>Scan ticket</span>
            </span>
            <span className={styles.sampleStub}>
              <Qr shape={codes[ticket.id]} />
            </span>
          </button>
        ))}
      </div>

      <div className={styles.phone}>
        <div className={styles.phoneBar}>
          <span>
            <strong>{state.online ? "Online" : "Offline"}</strong>
            <br />
            {state.queue.length === 0 ? "All scans uploaded" : `${state.queue.length} waiting to upload`}
          </span>
          <button type="button" role="switch" aria-checked={state.online} className={styles.signal} onClick={() => dispatch({ type: "toggleSignal" })}>
            Signal
            <span className={styles.track} aria-hidden="true" />
          </button>
        </div>
        <div className={styles.result} data-tone={tone(state.result)} role="status">
          <ResultText key={state.turn} result={state.result} />
        </div>
        <p className={styles.server}>
          <span>Guests the server has checked in</span>
          <strong>{state.usedOnServer.length}</strong>
        </p>
      </div>

      <p className={styles.demoFoot}>
        {next ? "Follow the steps, or scan the edited copy to see a fake refused." : "That is a night at the gate. Every guest is counted once."}{" "}
        <button type="button" className={styles.textButton} onClick={() => dispatch({ type: "reset" })}>
          Start again
        </button>
      </p>
    </div>
  );
}

function tone(result: SimResult | null): "idle" | "good" | "bad" {
  if (result?.kind === "admitted") return "good";
  if (result?.kind === "already_used" || result?.kind === "invalid") return "bad";
  return "idle";
}

function ResultText({ result }: { result: SimResult | null }) {
  if (!result) return <Lines title="Ready" detail="Pick a ticket to scan it." />;
  switch (result.kind) {
    case "offline":
      return <Lines title="No signal" detail="The phone still has the guest list. Keep scanning." />;
    case "online":
      return <Lines title="Back online" detail={result.uploaded === 0 ? "Nothing was waiting to upload." : `${result.uploaded} ${result.uploaded === 1 ? "scan" : "scans"} uploaded.`} />;
    case "invalid":
      return <Lines title="Not valid" detail="The signature does not match. This code was edited." />;
    case "already_used":
      return <Lines title="Already used" detail={`${result.ticket.type}, ${result.ticket.holder} is already inside.`} />;
    case "admitted":
      return <Lines title="Admit" detail={`${result.ticket.type}, ${result.ticket.holder}${result.offline ? " Will upload later." : ""}`} />;
  }
}

function Lines({ title, detail }: { title: string; detail: string }) {
  return (
    <span className={styles.resultText}>
      <strong>{title}</strong>
      <span>{detail}</span>
    </span>
  );
}
