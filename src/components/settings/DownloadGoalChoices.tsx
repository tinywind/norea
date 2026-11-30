import { Radio, Stack } from "@mantine/core";
import { useId, useState } from "react";
import type { NovelDownloadGoal } from "../../db/queries/novel-download-goal";
import { useTranslation } from "../../i18n";
import { AUTOMATIC_KEEP_AHEAD_CHOICES } from "../../store/download-goals";
import { SegmentedToggle } from "../SegmentedToggle";
import { SettingsFieldRow } from "../SettingsPrimitives";
import "../../styles/download-goals.css";

interface DownloadGoalChoicesProps {
  current: NovelDownloadGoal;
  disabled: boolean;
  onChoose: (goal: NovelDownloadGoal) => void;
}

/** The single automatic download policy, edited only in Settings. */
export function DownloadGoalChoices({ current, disabled, onChoose }: DownloadGoalChoicesProps) {
  const { t } = useTranslation();
  const groupId = useId();
  const [keepAheadCount, setKeepAheadCount] = useState(3);
  const shownKeepAheadCount = current.kind === "keep_ahead" ? current.count : keepAheadCount;
  const choiceRow = (choice: NovelDownloadGoal, title: string, subtitle: string) => {
    const selected = choice.kind === current.kind;
    return (
      <SettingsFieldRow description={subtitle} key={choice.kind} label={title}>
        <label className="norea-download-goal-radio-target">
          <Radio
            aria-label={title}
            checked={selected}
            disabled={disabled}
            name={groupId}
            onChange={() => onChoose(choice)}
            value={choice.kind}
          />
        </label>
      </SettingsFieldRow>
    );
  };
  return (
    <Stack aria-label={t("downloadGoals.section.goal")} className="norea-automatic-download-goals" gap={0} role="radiogroup">
      {choiceRow({ kind: "none" }, t("downloadGoals.kind.none"), t("downloadGoals.kind.none.description"))}
      {choiceRow({ kind: "keep_ahead", count: shownKeepAheadCount }, t("downloadGoals.kind.keepAhead"),
        t("downloadGoals.kind.keepAhead.description", { count: shownKeepAheadCount }))}
      {current.kind === "keep_ahead" ? <SegmentedToggle
        aria-label={t("downloadGoals.kind.keepAhead.countLabel")}
        className="norea-download-goal-count norea-download-goal-count--automatic"
        fullWidth
        data={AUTOMATIC_KEEP_AHEAD_CHOICES.map(count => ({ value: String(count), label: String(count) }))}
        disabled={disabled}
        onChange={value => {
          const count = Number(value);
          setKeepAheadCount(count);
          onChoose({ kind: "keep_ahead", count });
        }}
        value={String(shownKeepAheadCount)}
      /> : null}
      {choiceRow({ kind: "all_remaining" }, t("downloadGoals.kind.allRemaining"), t("downloadGoals.kind.allRemaining.many"))}
      {choiceRow({ kind: "entire" }, t("downloadGoals.kind.entire"), t("downloadGoals.kind.entire.many"))}
    </Stack>
  );
}
