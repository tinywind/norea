import { Button, Text } from "@mantine/core";
import { useTranslation, type TranslationKey } from "../../i18n";
import { StatusAlert } from "../ui/StatusAlert";
import type { NovelMergeDecisionSummary } from "./merge-map-rows";
import type { CompositionSummary } from "./merge-composition-editor";

export interface MergeNovelIdentity {
  name: string;
  pluginName: string;
}

export interface MergeConfirmSummary {
  decisions: NovelMergeDecisionSummary;
  composition?: CompositionSummary;
}

export interface MergeConfirmAction {
  error: string | null;
  pending: boolean;
  onConfirm: () => void;
}

export interface MergeConfirmCatalog {
  reloading?: boolean;
  onReload: () => void;
}

interface MergeConfirmStepProps {
  source: MergeNovelIdentity;
  target: MergeNovelIdentity;
  summary: MergeConfirmSummary;
  confirm: MergeConfirmAction;
  catalog?: MergeConfirmCatalog;
}

const SUMMARY_ROWS: readonly {
  key: keyof NovelMergeDecisionSummary;
  label: TranslationKey;
  /** Shown only when the count is above zero. */
  optional?: boolean;
}[] = [
  { key: "mapped", label: "novelMerge.confirm.mapped" },
  { key: "excluded", label: "novelMerge.confirm.excluded" },
  { key: "copyChoices", label: "novelMerge.confirm.copyChoices", optional: true },
  { key: "downloadsMoved", label: "novelMerge.confirm.downloadsMoved" },
  { key: "downloadsRemoved", label: "novelMerge.confirm.downloadsRemoved", optional: true },
  { key: "readMoved", label: "novelMerge.confirm.readMoved" },
  { key: "readDropped", label: "novelMerge.confirm.readDropped", optional: true },
];

export function MergeConfirmStep({
  source,
  target,
  summary: summaryData,
  confirm,
  catalog,
}: MergeConfirmStepProps) {
  const { name: sourceName, pluginName: sourcePluginName } = source;
  const { name: targetName, pluginName: targetPluginName } = target;
  const { decisions: summary, composition: compositionSummary } = summaryData;
  const { error, pending, onConfirm } = confirm;
  const onReloadCatalog = catalog?.onReload;
  const reloadingCatalog = catalog?.reloading;
  const { t } = useTranslation();

  return (
    <div className="norea-merge-confirm">
      <div className="norea-merge-step-body">
        <section className="norea-merge-confirm-card norea-surface">
          <div className="norea-merge-confirm-novels">
            <div>
              <Text c="dimmed" size="xs">
                {t("novelMerge.confirm.from", { source: sourcePluginName })}
              </Text>
              <Text fw="var(--norea-weight-bold)">{sourceName}</Text>
            </div>
            <div>
              <Text c="dimmed" size="xs">
                {t("novelMerge.confirm.to", { source: targetPluginName })}
              </Text>
              <Text fw="var(--norea-weight-bold)">{targetName}</Text>
            </div>
          </div>
          <dl className="norea-merge-confirm-counts">
            {compositionSummary ? (
              <>
                <div><dt>{t("novelMerge.confirm.total")}</dt><dd>{compositionSummary.total}</dd></div>
                <div><dt>{t("novelMerge.confirm.paired")}</dt><dd>{compositionSummary.paired}</dd></div>
                <div><dt>{t("novelMerge.confirm.sourceOnly")}</dt><dd>{compositionSummary.sourceOnly}</dd></div>
                <div><dt>{t("novelMerge.confirm.targetOnly")}</dt><dd>{compositionSummary.targetOnly}</dd></div>
                <div><dt>{t("novelMerge.confirm.excludedTarget")}</dt><dd>{compositionSummary.excludedTarget}</dd></div>
              </>
            ) : null}
            {SUMMARY_ROWS.filter((row) => !row.optional || summary[row.key] > 0).map(
              (row) => (
                <div key={row.key}>
                  <dt>{t(row.label)}</dt>
                  <dd>{summary[row.key]}</dd>
                </div>
              ),
            )}
          </dl>
          {compositionSummary ? <Text c="dimmed" size="sm">{t("novelMerge.confirm.orderPreserved")}</Text> : null}
          <StatusAlert color="warn">
            {t("novelMerge.confirm.warning", { source: sourceName, target: targetName })}
          </StatusAlert>
          {error ? (
            <StatusAlert color="danger" title={t("novelMerge.mergeFailed")}>
              <Text size="sm">{error}</Text>
              {onReloadCatalog ? <Button loading={reloadingCatalog} mt="sm" onClick={onReloadCatalog} variant="default">{t("novelMerge.catalog.reload")}</Button> : null}
            </StatusAlert>
          ) : null}
        </section>
      </div>
      <footer className="norea-merge-footer">
        <Button color="danger" disabled={Boolean(onReloadCatalog)} loading={pending} onClick={onConfirm}>
          {pending ? t("novelMerge.merging") : t("novelMerge.confirmation.confirm")}
        </Button>
      </footer>
    </div>
  );
}
