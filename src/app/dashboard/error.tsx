"use client";

import { UnexpectedError } from "@/components/error-notice";

/** Inside the dashboard layout, so its menu stays usable. */
export default function DashboardError({ retry }: { error: unknown; retry: () => void }) {
  return <UnexpectedError retry={retry} />;
}
