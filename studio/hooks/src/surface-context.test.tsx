import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { StudioSurfaceDescriptor } from '@kb-labs/plugin-contracts';
import {
  StudioSurfaceHostProvider,
  StudioSurfaceProvider,
  UISurfaceSlot,
  useStudioSurface,
  useStudioSurfaceHost,
  type StudioSurfaceHostBridge,
} from './surface-context';

const sampleDescriptor: StudioSurfaceDescriptor = {
  schema: 'kb.studio-surface/1',
  instanceId: 'inst-1',
  provider: 'plugin',
  ownerId: '@kb-labs/sample',
  surfaceId: 'summary',
  propsVersion: 1,
  placement: 'inline',
  props: { secret: 'SHOULD_NOT_LEAK' },
  fallback: { title: 'Sample', summary: 'SUMMARY_SHOULD_NOT_LEAK' },
};

function SurfaceConsumer() {
  const { descriptor, bridge } = useStudioSurface();
  return (
    <div data-testid="consumer">
      {descriptor.instanceId}:{typeof bridge.insertDraft}
    </div>
  );
}

function HostProbe() {
  const host = useStudioSurfaceHost();
  return <div data-testid="host">{host ? 'installed' : 'missing'}</div>;
}

describe('surface-context', () => {
  it('throws when useStudioSurface is called outside StudioSurfaceProvider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<SurfaceConsumer />)).toThrow(
      'useStudioSurface() must be called inside a mounted Studio surface.',
    );
    vi.restoreAllMocks();
  });

  it('provides descriptor and draft-only bridge via StudioSurfaceProvider', () => {
    const bridge: StudioSurfaceHostBridge = {
      insertDraft: vi.fn(),
      openInspector: vi.fn(),
      onAttentionChange: vi.fn(),
    };
    render(
      <StudioSurfaceProvider value={{ descriptor: sampleDescriptor, bridge }}>
        <SurfaceConsumer />
      </StudioSurfaceProvider>,
    );
    expect(screen.getByTestId('consumer').textContent).toBe('inst-1:function');
  });

  it('renders fallback without leaking descriptor props when no host renderer is installed', () => {
    const { container } = render(
      <>
        <HostProbe />
        <UISurfaceSlot
          descriptor={sampleDescriptor}
          fallback={<span data-testid="fallback">safe fallback</span>}
        />
      </>,
    );

    expect(screen.getByTestId('host').textContent).toBe('missing');
    expect(screen.getByTestId('fallback').textContent).toBe('safe fallback');
    expect(container.textContent).not.toContain('SHOULD_NOT_LEAK');
    expect(container.textContent).not.toContain('SUMMARY_SHOULD_NOT_LEAK');
  });

  it('renders nothing by default when no host renderer or fallback is provided', () => {
    const { container } = render(<UISurfaceSlot descriptor={sampleDescriptor} />);
    expect(container.textContent).toBe('');
  });

  it('delegates slot props to the installed StudioSurfaceHostProvider renderer', () => {
    const bridge: StudioSurfaceHostBridge = { onAttentionChange: vi.fn() };
    const fallback = <span>fallback</span>;
    const renderSurface = vi.fn((slotProps) => (
      <div data-testid="rendered">
        {slotProps.descriptor.surfaceId}:{slotProps.placement}
      </div>
    ));

    render(
      <StudioSurfaceHostProvider renderSurface={renderSurface}>
        <HostProbe />
        <UISurfaceSlot
          descriptor={sampleDescriptor}
          placement="inspector"
          bridge={bridge}
          fallback={fallback}
        />
      </StudioSurfaceHostProvider>,
    );

    expect(screen.getByTestId('host').textContent).toBe('installed');
    expect(screen.getByTestId('rendered').textContent).toBe('summary:inspector');
    expect(renderSurface).toHaveBeenCalledWith({
      descriptor: sampleDescriptor,
      placement: 'inspector',
      bridge,
      fallback,
    });
  });

  // case: S-510.1
  // case: S-510.2
  it('forwards pinContext, onLifecycleChange, and requestClose callbacks through UISurfaceSlot and useStudioSurface', () => {
    const pinContext = vi.fn();
    const onLifecycleChange = vi.fn();
    const requestClose = vi.fn();
    const bridge: StudioSurfaceHostBridge = {
      pinContext,
      onLifecycleChange,
      requestClose,
    };
    const pinned = {
      id: 'el-1',
      label: 'Primary button',
      kind: 'element' as const,
      selector: 'button[data-testid="save"]',
      sourceUrl: 'http://localhost:3040/p/agent',
      bounds: '120×36',
    };

    function LifecycleProbe() {
      const ctx = useStudioSurface();
      ctx.bridge.pinContext?.(pinned);
      ctx.bridge.onLifecycleChange?.('reconnecting');
      ctx.bridge.requestClose?.();
      return <div data-testid="probe">{ctx.descriptor.instanceId}</div>;
    }

    render(
      <StudioSurfaceHostProvider
        renderSurface={({ descriptor, bridge: slotBridge }) => (
          <StudioSurfaceProvider value={{ descriptor, bridge: slotBridge ?? {} }}>
            <LifecycleProbe />
          </StudioSurfaceProvider>
        )}
      >
        <UISurfaceSlot descriptor={sampleDescriptor} placement="inspector" bridge={bridge} />
      </StudioSurfaceHostProvider>,
    );

    expect(screen.getByTestId('probe').textContent).toBe('inst-1');
    expect(pinContext).toHaveBeenCalledWith(pinned);
    expect(onLifecycleChange).toHaveBeenCalledWith('reconnecting');
    expect(requestClose).toHaveBeenCalledTimes(1);
  });
});
