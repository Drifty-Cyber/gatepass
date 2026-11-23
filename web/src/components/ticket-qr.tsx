import "server-only";
import QRCode from "qrcode";

const PAYLOAD_PATTERN = /^GP1\.[A-Za-z0-9_-]{22}\.\d{1,12}\.[a-z0-9]{10}\.[A-Za-z0-9_-]{86}$/;

/**
 * Renders a ticket's signed payload as an inline SVG on the server. The SVG
 * comes from the qrcode library and the payload is checked against the
 * exact format first, so nothing user-controlled reaches the markup.
 */
export async function TicketQr({ payload, label }: { payload: string; label: string }) {
  if (!PAYLOAD_PATTERN.test(payload)) {
    return null;
  }

  const svg = await QRCode.toString(payload, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 2,
    color: { dark: "#000000", light: "#ffffff" },
  });

  return (
    <div
      role="img"
      aria-label={label}
      className="aspect-square w-full max-w-56 rounded-lg bg-white p-1 [&>svg]:h-full [&>svg]:w-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
