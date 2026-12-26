import { Box, type DOMElement, Text, useBoxMetrics, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';

import { type AdminApiClient, AdminApiClientError } from '../api-client';
import { ActivityIndicator } from '../components/activity-indicator';
import { ScreenSection } from '../components/screen-section';
import { useSetScreenMeta } from '../hooks/use-screen-meta';
import { useTerminalSize } from '../hooks/use-terminal-size';
import { MenuKeys, useMenuInput } from '../menu-keys';

const meta = {
  title: 'Self memory',
  breadcrumb: ['Home', 'Settings'],
  keys: [
    { key: '↑↓', label: 'Scroll' },
    { key: 'r', label: 'Refresh' },
    { key: 'esc', label: 'Back' },
  ],
};

export function SelfMemoryScreen({
  apiClient,
  onBack,
}: {
  apiClient: AdminApiClient;
  onBack: () => void;
}) {
  useSetScreenMeta(meta);
  const { height } = useTerminalSize();
  const [selfMemory, setSelfMemory] = useState<string | null>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const contentRef = useRef<DOMElement>(null);
  const { height: contentHeight } = useBoxMetrics(contentRef);
  const visibleLines = Math.max(3, height - 18);
  const maxOffset = Math.max(0, contentHeight - visibleLines);
  const scrollOffset = Math.min(offset, maxOffset);
  // revision is a manual refresh trigger, not request input.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh must rerun the read
  useEffect(() => {
    const controller = new AbortController();
    setSelfMemory(undefined);
    setLoadError(null);
    void apiClient
      .getSelfMemory(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setSelfMemory(value);
        setOffset(0);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(
          err instanceof AdminApiClientError
            ? err.message
            : 'Failed to load Self memory. Press r to retry.',
        );
      });
    return () => controller.abort();
  }, [apiClient, revision]);

  useMenuInput({
    [MenuKeys.Back]: onBack,
    r: () => setRevision((value) => value + 1),
  });
  useInput((_, key) => {
    const scroll = (delta: number) =>
      setOffset((value) =>
        Math.max(0, Math.min(maxOffset, Math.min(value, maxOffset) + delta)),
      );
    if (key.upArrow) scroll(-1);
    if (key.downArrow) scroll(1);
    if (key.pageUp) scroll(-visibleLines);
    if (key.pageDown) scroll(visibleLines);
  });

  return (
    <ScreenSection title="Self memory">
      <Text dimColor>Current facts · Read only</Text>
      {selfMemory === undefined && !loadError ? (
        <ActivityIndicator label="Loading Self memory..." />
      ) : null}
      {loadError ? <Text color="red">{loadError}</Text> : null}
      {selfMemory === null ? <Text>No Self memory yet.</Text> : null}
      {selfMemory ? (
        <>
          <Box
            flexDirection="column"
            height={visibleLines}
            overflow="hidden"
            marginY={1}
          >
            <Box
              ref={contentRef}
              alignSelf="flex-start"
              flexDirection="column"
              flexShrink={0}
              width="100%"
              position="relative"
              top={-scrollOffset}
            >
              <Text wrap="hard">{selfMemory}</Text>
            </Box>
          </Box>
          <Text dimColor>
            {selfMemory.length.toLocaleString()} characters · {scrollOffset + 1}
            –{Math.min(contentHeight, scrollOffset + visibleLines)} of{' '}
            {contentHeight} lines
          </Text>
        </>
      ) : null}
    </ScreenSection>
  );
}
