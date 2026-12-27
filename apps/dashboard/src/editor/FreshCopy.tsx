// Opens an editor from a copy read for this visit. One kept from an earlier visit can be older than
// what was saved since, here or elsewhere, and the editor's first save would write it back.
import { Button, ErrorNotice, LoadingRows } from '@swarm/ui/components';
import {
  useQuery,
  useQueryClient,
  type QueryKey,
  type UseQueryOptions,
} from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { savesClosed } from './closingSaves';

interface FreshCopyProps<T, Key extends QueryKey> {
  /** What is edited, as its editor names it to closeSaves or underway. */
  id: string;
  query: UseQueryOptions<T, Error, T, Key>;
  /** Said to screen readers while it loads. */
  loading: string;
  rows?: number;
  /** Heading for when it can't be read. */
  unavailable: string;
  /** The way back from there. */
  back: ReactNode;
  /** The editor. Gets later copies too, and has to keep what the person typed over them. */
  children: (copy: T) => ReactNode;
}

export function FreshCopy<T, Key extends QueryKey>(props: FreshCopyProps<T, Key>) {
  // Routes keep their component when only the id changes; each thing edited opens on its own.
  return <AfterSaves key={props.id} {...props} />;
}

/** An editor of the same thing that has just closed may still be saving: read it after that. */
function AfterSaves<T, Key extends QueryKey>(props: FreshCopyProps<T, Key>) {
  const { id, query, loading, rows = 6 } = props;
  const client = useQueryClient();
  const [ready, setReady] = useState(false);
  const [queryKey] = useState(() => query.queryKey);
  useEffect(() => {
    let left = false;
    void savesClosed(id)
      // A read that began before that save would bring the text from before it.
      .then(() => client.cancelQueries({ queryKey, exact: true }))
      .then(() => {
        if (!left) setReady(true);
      });
    return () => {
      left = true;
    };
  }, [client, id, queryKey]);
  if (!ready) return <LoadingRows label={loading} rows={rows} />;
  return <ReadNow {...props} />;
}

function ReadNow<T, Key extends QueryKey>({
  query,
  loading,
  rows = 6,
  unavailable,
  back,
  children,
}: FreshCopyProps<T, Key>) {
  const copy = useQuery({ ...query, refetchOnMount: 'always' });
  // Decided once: a later refetch, or one that fails, never takes the open editor away.
  const [opened, setOpened] = useState(false);
  if (!opened && copy.isSuccess && copy.isFetchedAfterMount) setOpened(true);
  if (!opened && copy.isError) {
    return (
      <ErrorNotice
        title={unavailable}
        message={copy.error.message}
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" loading={copy.isFetching} onClick={() => void copy.refetch()}>
              Try again
            </Button>
            {back}
          </div>
        }
      />
    );
  }
  if (!opened || copy.data === undefined) return <LoadingRows label={loading} rows={rows} />;
  return children(copy.data);
}
