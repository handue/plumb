import { actionOf, draftChanges, SEVERITIES, type Severity } from "./ai/schema";
import type { Preset } from "./presets";
import type { Area, Finding, Photo, Visit, VisitSummary } from "./store";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * Reviewed findings first: High, then Moderate, Low. Then the findings the
 * cloud has not reviewed, by the device's draft severity where there is one.
 */
function reportOrder(a: Finding, b: Finding): number {
  const rank = (finding: Finding): number =>
    finding.polish
      ? SEVERITIES.length + SEVERITIES.indexOf(finding.polish.severity)
      : finding.draft
        ? SEVERITIES.indexOf(finding.draft.severity)
        : -1;
  return rank(b) - rank(a) || a.seq - b.seq;
}

export interface ReportData {
  visit: Visit;
  preset: Preset;
  findings: Finding[];
  areas: Area[];
  summary: {
    /** The model-written summary of the findings as they are now, if any. */
    stored: VisitSummary | null;
    /** What the summary step is doing or waiting for, if anything. */
    status: string | null;
  };
  photosOf(findingId: string): Photo[];
  photoUrl(photo: Photo): string;
}

/**
 * Builds the printable report from what is stored. It only states what the
 * data shows: findings without a cloud review are listed as such.
 */
export function renderReport(paper: HTMLElement, data: ReportData): void {
  const { visit, preset, findings, areas } = data;
  const areaName = (finding: Finding): string =>
    areas.find((area) => area.id === finding.areaId)?.name ?? "Not filed";

  const polished = findings.filter((finding) => finding.polish);
  const waiting = findings.length - polished.length;
  // Device drafts the cloud has not reviewed yet, and those it has.
  const drafted = findings.filter((finding) => finding.draft && !finding.polish);
  const compared = findings.filter((finding) => finding.draft && finding.polish);
  const count = (severity: Severity): number =>
    polished.filter((finding) => finding.polish?.severity === severity).length;

  const header = el("header", "paper-head");
  const titles = el("div");
  titles.append(
    el("h1", undefined, preset.reportTitle),
    el("p", "paper-site", visit.site || "Unnamed site"),
  );
  const complete = findings.length > 0 && waiting === 0;
  const stamp = el(
    "p",
    complete ? "stamp stamp-ready" : "stamp stamp-draft",
    // Complete means every finding has a severity, not that it was signed off.
    complete ? "Ready for review" : "Draft",
  );
  header.append(titles, stamp);

  const photoCount = findings.reduce(
    (sum, finding) => sum + data.photosOf(finding.id).length,
    0,
  );
  const readPhotos = findings.reduce(
    (sum, finding) =>
      sum + data.photosOf(finding.id).filter((photo) => photo.readByModel).length,
    0,
  );
  const meta = el(
    "p",
    "paper-meta",
    [
      visit.typeLabel,
      ...(Number.isNaN(Date.parse(visit.startedAt))
        ? []
        : [
            `visit started ${new Date(visit.startedAt).toLocaleDateString("en-US", { dateStyle: "long" })}`,
          ]),
      plural(findings.length, "finding"),
      ...(photoCount > 0 ? [plural(photoCount, "photo")] : []),
    ].join(", ") + ".",
  );

  paper.replaceChildren(header, meta);

  if (findings.length === 0) {
    paper.append(
      el(
        "p",
        "paper-empty",
        "There is nothing to report yet. Capture a finding first.",
      ),
    );
    return;
  }

  // The model-written summary, with the tier that wrote it.
  const brief = data.summary.stored;
  if (brief || data.summary.status) {
    const box = el("div", "paper-brief");
    if (brief) {
      box.append(
        el("p", "paper-brief-text", brief.text),
        el(
          "p",
          "paper-brief-source",
          brief.tier === "in_cloud"
            ? "Summary written by Gemini in the cloud."
            : brief.offline
              ? `Draft summary, written on this device with no connection${brief.simulated ? " (simulated offline)" : ""}.`
              : "Draft summary, written on this device because the cloud call failed.",
        ),
      );
    }
    if (data.summary.status) {
      const status = el("p", "paper-brief-status", data.summary.status);
      status.setAttribute("role", "status");
      box.append(status);
    }
    paper.append(box);
  }

  // Summary: one sentence, then the count per area.
  const parts = [
    `${count("High")} high`,
    `${count("Moderate")} moderate`,
    `${count("Low")} low`,
  ];
  const summary = el("div", "paper-summary");
  const sentence = el("p");
  sentence.append(el("b", undefined, "Summary: "));
  sentence.append(
    polished.length === 0
      ? "No finding has been reviewed yet."
      : `${parts.join(", ")}.`,
  );
  if (waiting > 0 && drafted.length === 0) {
    sentence.append(
      ` ${plural(waiting, "finding")} ${waiting === 1 ? "has" : "have"} no severity yet and ${waiting === 1 ? "is" : "are"} marked as not reviewed.`,
    );
  } else if (waiting > 0) {
    // Say what the list shows: a draft chip is not a "Not reviewed" chip.
    const undrafted = waiting - drafted.length;
    const marks = [
      `${drafted.length} ${drafted.length === 1 ? "carries" : "carry"} a draft from the on-device model (marked Draft, not counted here)`,
      ...(undrafted > 0
        ? [`${undrafted} ${undrafted === 1 ? "is" : "are"} marked Not reviewed`]
        : []),
    ];
    sentence.append(
      ` ${plural(waiting, "finding")} ${waiting === 1 ? "has" : "have"} no cloud severity yet: ${marks.join(" and ")}.`,
    );
  }
  summary.append(sentence);

  const areaList = el("ul", "paper-areas");
  for (const area of areas) {
    const inArea = findings.filter((finding) => finding.areaId === area.id);
    if (inArea.length === 0) continue;
    const worst = inArea.reduce<Severity | null>((known, finding) => {
      const severity = finding.polish?.severity;
      if (!severity) return known;
      return !known || SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(known)
        ? severity
        : known;
    }, null);
    const item = el("li");
    item.dataset.key = worst ? worst.toLowerCase() : "draft";
    // Severity in words as well as in the dot's color.
    const level = worst
      ? inArea.length === 1
        ? worst.toLowerCase()
        : `worst: ${worst.toLowerCase()}`
      : "not reviewed";
    item.append(
      el("b", undefined, area.name),
      el("span", undefined, `${plural(inArea.length, "finding")} (${level})`),
    );
    areaList.append(item);
  }
  if (areaList.childElementCount > 0) summary.append(areaList);
  paper.append(summary);

  paper.append(el("h2", "paper-heading", preset.findingsHeading));

  const list = el("ol", "paper-findings");
  for (const finding of [...findings].sort(reportOrder)) {
    const item = el("li");
    const severity = finding.polish?.severity;
    const draft = finding.polish ? null : (finding.draft ?? null);
    const chip = el(
      "span",
      "chip",
      severity ?? (draft ? `Draft: ${draft.severity}` : "Not reviewed"),
    );
    chip.dataset.key = (severity ?? draft?.severity ?? "draft").toLowerCase();
    if (draft) chip.classList.add("chip-draft");

    const body = el("div", "paper-finding");
    const lead = el("p");
    lead.append(el("b", undefined, `${areaName(finding)}. `));
    if (finding.polish) {
      lead.append(finding.polish.sentence);
    } else if (draft) {
      lead.append(draft.sentence);
    } else if (finding.extraction) {
      const { item: what, issue, size_cm, size_value, size_unit } =
        finding.extraction;
      // The size as the note gave it, when the finding has it.
      const size =
        size_cm === null
          ? ""
          : size_value != null && size_unit != null
            ? `, about ${size_value} ${size_unit}`
            : `, about ${size_cm} cm`;
      const text = `${what}: ${issue}${size}.`;
      lead.append(text.charAt(0).toUpperCase() + text.slice(1));
    } else {
      lead.append("Note not structured yet.");
    }
    body.append(lead);

    const flags: string[] = [];
    if (finding.polish?.safety_flag) flags.push("Safety concern");
    if (finding.polish?.water_flag) flags.push("Water related");
    if (flags.length > 0) body.append(el("p", "paper-flags", flags.join(", ")));
    const action = finding.polish ? actionOf(finding.polish) : "";
    if (action) {
      const line = el("p", "paper-action");
      line.append(el("b", undefined, "Recommended action: "), action);
      body.append(line);
    }
    const draftAction = draft ? actionOf(draft) : "";
    if (draft) {
      const draftFlags = [
        ...(draft.safety_flag ? ["Safety concern"] : []),
        ...(draft.water_flag ? ["Water related"] : []),
      ];
      if (draftFlags.length > 0) {
        body.append(el("p", "paper-flags", `Draft flags: ${draftFlags.join(", ")}`));
      }
      if (draftAction) {
        const line = el("p", "paper-action");
        line.append(el("b", undefined, "Draft action: "), draftAction);
        body.append(line);
      }
      body.append(
        el(
          "p",
          "paper-note",
          `Draft wording${draftAction ? ", severity and action" : " and severity"} from the on-device model. Not reviewed by the cloud yet.`,
        ),
      );
    }

    body.append(el("p", "paper-note", `Inspector's note: "${finding.note}"`));

    const photos = data.photosOf(finding.id);
    if (photos.length > 0) {
      const strip = el("div", "paper-photos");
      photos.forEach((photo, index) => {
        const image = el("img");
        image.src = data.photoUrl(photo);
        image.width = photo.width;
        image.height = photo.height;
        image.alt = `Photo ${index + 1} of finding ${finding.seq}, attached by the inspector`;
        strip.append(image);
      });
      body.append(strip);
    }

    // The list is sorted by severity, so the capture number sits to the side.
    const key = el("div", "paper-key");
    key.append(chip, el("span", "paper-ref", `Finding ${finding.seq}`));
    item.append(key, body);
    list.append(item);
  }
  paper.append(list);

  const structured = findings.filter((finding) => finding.extraction).length;
  const onDevice = findings.filter(
    (finding) => finding.extractionTier === "on_device",
  ).length;
  const offline = findings.filter(
    (finding) => finding.extractedOffline && finding.extractionTier === "on_device",
  );
  const simulated = offline.filter((finding) => finding.extractedSimulated).length;
  const real = offline.length - simulated;
  const how = [
    ...(real > 0 ? [`${real} of them with no connection`] : []),
    ...(simulated > 0
      ? [`${simulated} with the connection switched off by the demo control (simulated offline)`]
      : []),
  ];
  const simulatedNote = (list: Finding[]): string => {
    const count = list.filter((finding) => finding.draft?.simulated).length;
    return count > 0 ? ` (${count} with simulated offline)` : "";
  };
  const keptSeverity = compared.filter(
    (finding) => finding.draft!.severity === finding.polish!.severity,
  ).length;
  const changed = compared.filter(
    (finding) => draftChanges(finding.draft!, finding.polish!).length > 0,
  ).length;
  // Findings stored before the action field existed have none to attribute.
  const cloudWrote = polished.some((finding) => finding.polish && actionOf(finding.polish))
    ? "Report wording, severity and recommended actions"
    : "Report wording and severity";
  const deviceDrafted = drafted.some((finding) => finding.draft && actionOf(finding.draft))
    ? "a draft sentence, severity and action"
    : "a draft sentence and severity";
  const provenance = [
    `${onDevice} of ${plural(structured, "structured note")} ${onDevice === 1 ? "was" : "were"} turned into fields on the inspector's device${how.length > 0 ? `, ${how.join(" and ")}` : ""}.`,
    polished.length === 0
      ? "Report wording, severity and recommended actions are added by Gemini in the cloud once there is a connection."
      : waiting === 0
        ? `${cloudWrote} were written by Gemini in the cloud. Both steps ran through Firebase AI Logic.`
        : `${cloudWrote} for ${polished.length} of ${plural(findings.length, "finding")} were written by Gemini in the cloud; the rest show the captured fields${drafted.length > 0 ? " or a device draft" : ""} and are marked Not reviewed${drafted.length > 0 ? " or Draft" : ""}. Both steps ran through Firebase AI Logic.`,
    ...(drafted.length > 0
      ? [
          `${plural(drafted.length, "finding")} ${drafted.length === 1 ? "has" : "have"} ${deviceDrafted} written by the on-device model with no connection${simulatedNote(drafted)}, waiting for the cloud review.`,
        ]
      : compared.length > 0
        ? [
            `The on-device model drafted the judgment for ${plural(compared.length, "finding")} with no connection${simulatedNote(compared)}; the cloud kept the device's severity on ${keptSeverity} of ${compared.length} and changed its severity or safety flag on ${changed}.`,
          ]
        : []),
    ...(brief
      ? [
          brief.tier === "in_cloud"
            ? "The summary at the top was written by Gemini in the cloud."
            : brief.offline
              ? `The summary at the top is a draft written by the on-device model with no connection${brief.simulated ? " (simulated offline)" : ""}; Gemini in the cloud rewrites it once there is a connection.`
              : "The summary at the top is a draft written by the on-device model, because the cloud call failed.",
        ]
      : []),
    ...(photoCount > 0
      ? [
          readPhotos > 0
            ? `Photos were attached by the inspector. ${plural(readPhotos, "photo")} ${readPhotos === 1 ? "was" : "were"} given to the on-device model to draft a note; no photo was sent to the cloud.`
            : "Photos were attached by the inspector and were not analyzed by a model.",
        ]
      : []),
    "Severity and recommended actions are a model's suggestions. An inspector should review this report before it is sent.",
  ];
  paper.append(
    el("h2", "paper-heading paper-heading-small", "How this report was produced"),
    el("p", "paper-foot", provenance.join(" ")),
  );
  const sign = el("p", "paper-sign");
  sign.append(el("span", undefined, "Reviewed by"), el("span", undefined, "Date"));
  paper.append(sign);
}
