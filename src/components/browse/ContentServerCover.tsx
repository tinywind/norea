import { useQuery } from "@tanstack/react-query";
import { serverCatalogCoverSource, type ServerWorkSummary } from "../../lib/content-sync/browse";
import { ConsoleCover } from "../ConsolePrimitives";

interface ContentServerCoverProps {
  height?: number | string;
  server: string;
  token: string;
  width?: number | string;
  work: ServerWorkSummary;
}

export function ContentServerCover({
  height = 152,
  server,
  token,
  width = 104,
  work,
}: ContentServerCoverProps) {
  const cover = useQuery({
    queryKey: ["content-server", server, "cover", work.id, work.sequence, work.overrideRevision ?? 0],
    queryFn: ({ signal }) => serverCatalogCoverSource(server, token, work.id, signal),
    enabled: work.hasCover,
    staleTime: Infinity,
    retry: false,
  });
  return <ConsoleCover alt={work.novel.name} src={cover.data ?? null} height={height} width={width} />;
}
