import { Button, Loader, Text } from "@mantine/core";
import { useTranslation } from "../../i18n";
import type { GlobalSearchResult } from "../../lib/plugins/global-search";
import { pluginManager } from "../../lib/plugins/manager";
import type { NovelItem, Plugin } from "../../lib/plugins/types";
import { SearchBar } from "../SearchBar";
import { SourceAccessNotice } from "../SourceAccessVerifyButton";
import { SourceNovelCover } from "../SourceNovelCover";
import { CheckIcon } from "../ui/icons";
import { ListRow } from "../ui/ListRow";
import { StatusAlert } from "../ui/StatusAlert";

export interface MergeTargetCandidate {
  item: NovelItem;
  pluginId: string;
  pluginName: string;
}

export function mergeTargetKey(candidate: Pick<MergeTargetCandidate, "item" | "pluginId">): string {
  return `${candidate.pluginId}:${candidate.item.path}`;
}

export interface MergeChooseSource {
  name: string;
}

export interface MergeChoosePlugins {
  empty: boolean;
  error: string | null;
}

export interface MergeChooseSearch {
  text: string;
  searching: boolean;
  settled: boolean;
  error: string | null;
  results: readonly GlobalSearchResult[];
  /** Target sources whose search has not settled yet. */
  waitingSources: readonly Pick<Plugin, "id" | "name">[];
  onTextChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export interface MergeChooseSelection {
  selectedKey: string | null;
  previewingKey: string | null;
  previewError: string | null;
  onPick: (candidate: MergeTargetCandidate) => void;
  onContinue: () => void;
}

interface MergeChooseStepProps {
  source: MergeChooseSource;
  plugins: MergeChoosePlugins;
  search: MergeChooseSearch;
  selection: MergeChooseSelection;
}

export function MergeChooseStep({
  source,
  plugins,
  search,
  selection,
}: MergeChooseStepProps) {
  const { name: sourceName } = source;
  const { empty: noTargetPlugins, error: pluginsError } = plugins;
  const {
    text: searchText,
    searching,
    settled: searchSettled,
    error: searchError,
    results,
    waitingSources,
    onTextChange: onSearchTextChange,
    onSubmit: onSearch,
    onCancel: onCancelSearch,
  } = search;
  const {
    selectedKey,
    previewingKey,
    previewError,
    onPick,
    onContinue,
  } = selection;
  const { t } = useTranslation();
  const withNovels = results.filter((result) => !result.error && result.novels.length > 0);
  const failed = results.filter((result) => result.error);

  return (
    <div className="norea-merge-choose">
      <div className="norea-merge-step-body">
        <Text c="dimmed" size="sm">
          {t("novelMerge.choose.description", { source: sourceName })}
        </Text>
        {pluginsError ? (
          <StatusAlert color="danger" title={t("common.loadFailed")}>
            {pluginsError}
          </StatusAlert>
        ) : noTargetPlugins ? (
          <StatusAlert color="warn">{t("novelMerge.findTarget.noPlugins")}</StatusAlert>
        ) : (
          <SearchBar
            onChange={onSearchTextChange}
            onSubmit={onSearch}
            placeholder={t("novelMerge.findTarget.placeholder")}
            value={searchText}
          />
        )}

        {searching ? (
          <div className="norea-merge-search-state" role="status">
            <Loader size="sm" />
            <Text size="sm">{t("novelMerge.findTarget.searching")}</Text>
            <Button onClick={onCancelSearch} size="xs" variant="default">
              {t("common.cancel")}
            </Button>
          </div>
        ) : null}
        {waitingSources.map((source) => (
          <SourceAccessNotice
            active
            key={source.id}
            sourceId={source.id}
            sourceName={source.name}
          />
        ))}
        {searchError ? (
          <StatusAlert color="danger" title={t("novelMerge.findTarget.searchFailed")}>
            {searchError}
          </StatusAlert>
        ) : null}
        {previewError ? (
          <StatusAlert color="danger" title={t("novelMerge.findTarget.previewFailed")}>
            {previewError}
          </StatusAlert>
        ) : null}

        {withNovels.map((result) => (
          <section
            aria-label={result.pluginName}
            className="norea-merge-result-group"
            key={result.pluginId}
          >
            <h2 className="norea-merge-result-group-title">
              <span>{result.pluginName}</span>
              <Text c="dimmed" component="span" size="xs">
                {t("novelMerge.findTarget.resultCount", { count: result.novels.length })}
              </Text>
            </h2>
            {result.novels.map((item, index) => {
              const candidate = {
                item,
                pluginId: result.pluginId,
                pluginName: result.pluginName,
              };
              const key = mergeTargetKey(candidate);
              const selected = key === selectedKey;
              return (
                <ListRow
                  aria-current={selected ? "true" : undefined}
                  className="norea-merge-result-row"
                  disabled={previewingKey !== null}
                  key={`${key}:${index}`}
                  leading={
                    <SourceNovelCover
                      height="3.5rem"
                      item={item}
                      plugin={pluginManager.getPlugin(result.pluginId)}
                      width="2.5rem"
                    />
                  }
                  onClick={() => onPick(candidate)}
                  selected={selected}
                  subtitle={
                    selected
                      ? t("novelMerge.choose.selected")
                      : previewingKey === key
                        ? t("novelMerge.choose.loadingChapters")
                        : undefined
                  }
                  title={item.name}
                  trailing={
                    previewingKey === key ? (
                      <Loader size="xs" />
                    ) : selected ? (
                      <CheckIcon />
                    ) : undefined
                  }
                />
              );
            })}
          </section>
        ))}

        {searchSettled && withNovels.length === 0 ? (
          <Text c="dimmed" size="sm">
            {t("novelMerge.findTarget.noResults")}
          </Text>
        ) : null}
        {failed.length > 0 ? (
          <details className="norea-merge-failed-sources">
            <summary>
              {t("novelMerge.choose.failedSources", { count: failed.length })}
            </summary>
            <ul>
              {failed.map((result) => (
                <li key={result.pluginId}>
                  <strong>{result.pluginName}</strong>: {result.error}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>

      {selectedKey ? (
        <footer className="norea-merge-footer">
          <Button disabled={previewingKey !== null} onClick={onContinue}>
            {t("novelMerge.continue")}
          </Button>
        </footer>
      ) : null}
    </div>
  );
}
