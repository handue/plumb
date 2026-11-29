import { GENERAL_AREA, type Extraction } from "./ai/schema";
import { formatBytes } from "./photos";
import type { CallRecord, Finding } from "./store";

/**
 * Fields the model filled in from one note. A size it left null and an area
 * it could not name are not counted; the water flag is always a decision.
 */
function filledFields(extraction: Extraction): number {
  const area = extraction.area.trim().toLowerCase();
  return (
    (area !== "" && area !== GENERAL_AREA.toLowerCase() ? 1 : 0) +
    (extraction.item.trim() ? 1 : 0) +
    (extraction.issue.trim() ? 1 : 0) +
    (extraction.size_cm !== null ? 1 : 0) +
    1
  );
}

export interface Kpi {
  key: "offline-fields" | "offline-upload" | "cloud-calls" | "device-latency";
  label: string;
  value: string;
  detail: string;
  /** A second detail line, shown only when there is something to say. */
  note?: string;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** True if the app was offline, for real or by the demo control, at call start. */
function wasOffline(record: CallRecord): boolean {
  return record.simulatedOffline || !record.browserOnline;
}

/**
 * Figures for the bottom dock. Every value is counted from the findings and
 * the routing log stored on this device. Nothing here is estimated.
 */
export function computeKpis(findings: Finding[], log: CallRecord[]): Kpi[] {
  // The warm-up call loads the model into memory. It is in the routing log,
  // but it is not work on a note, so the figures leave it out.
  const calls = log.filter((record) => record.step !== "warmup");
  const offlineFindings = findings.filter(
    (finding) =>
      finding.extraction &&
      finding.extractedOffline &&
      finding.extractionTier === "on_device",
  );
  const offlineNotes = offlineFindings.length;
  const offlineFields = offlineFindings.reduce(
    (sum, finding) => sum + filledFields(finding.extraction!),
    0,
  );
  const simulatedNotes = offlineFindings.filter(
    (finding) => finding.extractedSimulated,
  ).length;

  const cloudWhileOffline = calls.filter(
    (record) => record.tier === "in_cloud" && wasOffline(record),
  );
  const offlineBytes = cloudWhileOffline.reduce(
    (sum, record) => sum + record.promptBytes,
    0,
  );
  const offlineCalls = calls.filter(wasOffline).length;
  const simulatedCalls = calls.filter(
    (record) => record.simulatedOffline && record.browserOnline,
  ).length;
  const simulatedNote = (count: number): string =>
    count === 0 ? "" : ` (${count} simulated offline)`;

  const cloudPolish = calls.filter(
    (record) => record.tier === "in_cloud" && record.step === "polish",
  ).length;
  // The visit summary is its own step: neither a polish nor a capture call.
  const cloudSummary = calls.filter(
    (record) => record.tier === "in_cloud" && record.step === "summary",
  ).length;
  const cloudOther = calls.filter(
    (record) =>
      record.tier === "in_cloud" &&
      record.step !== "polish" &&
      record.step !== "summary",
  ).length;
  const cloudExtra = [
    ...(cloudOther > 0 ? [plural(cloudOther, "capture call")] : []),
    ...(cloudSummary > 0 ? [plural(cloudSummary, "summary call")] : []),
  ];

  // Findings the device drafted a judgment for and the cloud then reviewed.
  const compared = findings.filter((finding) => finding.draft && finding.polish);
  const severityKept = compared.filter(
    (finding) => finding.draft!.severity === finding.polish!.severity,
  ).length;

  // A summary reads the whole visit, and a draft review is a second, longer
  // call on a note that was already structured. Neither is comparable with
  // the structure calls, so both are left out of this figure.
  const deviceTimes = calls
    .filter(
      (record) =>
        record.tier === "on_device" &&
        record.step !== "summary" &&
        record.step !== "judge",
    )
    .map((record) => record.ms);
  const deviceMedian = median(deviceTimes);

  return [
    {
      key: "offline-fields",
      label: "Fields extracted offline",
      value: String(offlineFields),
      detail:
        offlineNotes === 0
          ? "No note structured offline yet"
          : `From ${plural(offlineNotes, "note")}, on device${simulatedNote(simulatedNotes)}`,
    },
    {
      key: "offline-upload",
      label: "Uploaded while offline",
      value: formatBytes(offlineBytes),
      detail:
        offlineCalls === 0
          ? "No model calls made offline yet"
          : `Prompt bytes, ${plural(offlineCalls, "offline call")}${simulatedNote(simulatedCalls)}`,
    },
    {
      key: "cloud-calls",
      label: "Cloud polish calls",
      value: String(cloudPolish),
      // One detail block: the dock has a fixed height, so the agreement
      // line takes the place of the filler text instead of adding to it.
      detail:
        compared.length > 0
          ? `${cloudExtra.length === 0 ? "" : `Plus ${cloudExtra.join(" and ")}. `}Cloud kept the device's severity on ${severityKept} of ${plural(compared.length, "draft")}`
          : cloudExtra.length === 0
            ? "Answered by the cloud model"
            : `Plus ${cloudExtra.join(" and ")} answered in cloud`,
    },
    {
      key: "device-latency",
      label: "On-device latency",
      value:
        deviceMedian === null
          ? "No calls yet"
          : `${deviceMedian.toLocaleString("en-US")} ms`,
      detail:
        deviceMedian === null
          ? "Measured in this browser"
          : `Median of ${plural(deviceTimes.length, "call")}, measured here`,
    },
  ];
}
