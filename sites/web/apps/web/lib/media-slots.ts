export interface MediaSlotConfig {
  id: 'heroTrailer' | 'mcpHub' | 'worktreeAgent' | 'releaseActivity';
  /** Set to '/media/<file>.mp4' once recorded. When null, poster image is rendered in a 16:9 Studio frame. */
  videoSrc: string | null;
  poster: string;
  label: string;
  statusLine: string;
  dropFile: string;
}

export const MEDIA_SLOTS: Record<MediaSlotConfig['id'], MediaSlotConfig> = {
  heroTrailer: {
    id: 'heroTrailer',
    videoSrc: null,
    poster: '/screenshots/workflow-in-progress.png',
    label: 'Launch trailer · 55s',
    statusLine: 'kb-labs · studio · local · port 3000',
    dropFile: 'public/media/hero-trailer.mp4',
  },
  mcpHub: {
    id: 'mcpHub',
    videoSrc: null,
    poster: '/screenshots/settings-configuration-displaying.png',
    label: 'Auto-MCP hub · >32 tools',
    statusLine: 'POST /api/v1/projects/:id/mcp · 38 tools · auto-search',
    dropFile: 'public/media/demo-mcp-hub.mp4',
  },
  worktreeAgent: {
    id: 'worktreeAgent',
    videoSrc: null,
    poster: '/screenshots/workflow-in-progress.png',
    label: 'Worktree agent · Ask approval',
    statusLine: 'worktree/feat-rate-limit · mode: Ask · budget: 80k tokens',
    dropFile: 'public/media/demo-worktree-agent.mp4',
  },
  releaseActivity: {
    id: 'releaseActivity',
    videoSrc: null,
    poster: '/screenshots/release-manager-ui-example.png',
    label: 'Commit & release · Activity gate',
    statusLine: 'plugin:@kb-labs/release/dry-run · builtin:approval · paused',
    dropFile: 'public/media/demo-release-activity.mp4',
  },
};
