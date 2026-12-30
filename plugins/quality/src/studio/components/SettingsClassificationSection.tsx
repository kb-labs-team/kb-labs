import * as React from 'react';
import {
  UIButton,
  UIDrawer,
  UIField,
  UIInput,
  UIInputNumber,
  UISwitch,
  UITag,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  CodebaseClassification,
  ZonePolicyRule,
} from '../../contracts/index.js';
import styles from './QualityStudio.module.css';

export interface SettingsClassificationSectionProps {
  classification: CodebaseClassification;
  zones: ZonePolicyRule[];
  devkitActive?: boolean;
  onChangeClassification: (
    updater: (prev: CodebaseClassification) => CodebaseClassification,
  ) => void;
  onChangeZones: (updater: (prev: ZonePolicyRule[]) => ZonePolicyRule[]) => void;
}

const COLLAPSED_IGNORE_GLOB_LIMIT = 8;

export function SettingsClassificationSection({
  classification,
  zones,
  devkitActive = false,
  onChangeClassification,
  onChangeZones,
}: SettingsClassificationSectionProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/quality');

  const [newTestGlob, setNewTestGlob] = React.useState('');
  const [newIgnoreGlob, setNewIgnoreGlob] = React.useState('');
  const [showAllIgnoreGlobs, setShowAllIgnoreGlobs] = React.useState(false);

  const [zoneDrawerOpen, setZoneDrawerOpen] = React.useState(false);
  const [zoneIdInput, setZoneIdInput] = React.useState('');
  const [zoneLabelInput, setZoneLabelInput] = React.useState('');
  const [zoneLayerInput, setZoneLayerInput] = React.useState<number>(0);
  const [zoneGlobsInput, setZoneGlobsInput] = React.useState('');
  const [zoneAllowInput, setZoneAllowInput] = React.useState('');
  const [zoneIsolateInput, setZoneIsolateInput] = React.useState(false);
  const [zoneNoNodeInput, setZoneNoNodeInput] = React.useState(false);

  const handleAddGlob = (kind: 'testGlobs' | 'ignoreGlobs', rawVal: string) => {
    const trimmed = rawVal.trim();
    if (!trimmed) {
      return;
    }
    onChangeClassification((prev) => {
      if (prev[kind].includes(trimmed)) {
        return prev;
      }
      return {
        ...prev,
        [kind]: [...prev[kind], trimmed],
      };
    });
    if (kind === 'testGlobs') {
      setNewTestGlob('');
    } else {
      setNewIgnoreGlob('');
      setShowAllIgnoreGlobs(true);
    }
  };

  const handleRemoveGlob = (kind: 'testGlobs' | 'ignoreGlobs', target: string) => {
    onChangeClassification((prev) => ({
      ...prev,
      [kind]: prev[kind].filter((g) => g !== target),
    }));
  };

  const handleCreateZone = () => {
    const id = zoneIdInput.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const label = zoneLabelInput.trim() || id;
    const globs = zoneGlobsInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!id || globs.length === 0) {
      return;
    }
    const allowOnly = zoneAllowInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const nextZone: ZonePolicyRule = {
      id,
      label,
      layer: zoneLayerInput,
      globs,
      ...(allowOnly.length > 0 ? { allowOnly } : {}),
      ...(zoneIsolateInput ? { isolateSiblings: true } : {}),
      ...(zoneNoNodeInput ? { forbidNodeBuiltins: true } : {}),
    };

    onChangeZones((prev) => [...prev.filter((z) => z.id !== id), nextZone]);
    setZoneIdInput('');
    setZoneLabelInput('');
    setZoneLayerInput(0);
    setZoneGlobsInput('');
    setZoneAllowInput('');
    setZoneIsolateInput(false);
    setZoneNoNodeInput(false);
    setZoneDrawerOpen(false);
  };

  const canCollapseIgnoreGlobs = classification.ignoreGlobs.length > COLLAPSED_IGNORE_GLOB_LIMIT;
  const visibleIgnoreGlobs =
    canCollapseIgnoreGlobs && !showAllIgnoreGlobs
      ? classification.ignoreGlobs.slice(0, COLLAPSED_IGNORE_GLOB_LIMIT)
      : classification.ignoreGlobs;

  return (
    <React.Fragment>
      <section className={styles.settingsSectionBlock}>
        <div className={styles.settingsSectionHeaderRow}>
          <div className={styles.settingsSectionHeadText}>
            <h2 className={styles.settingsSectionTitle}>
              {t(
                'settings.classification.title',
                undefined,
                'Codebase classification & fallback zones',
              )}
            </h2>
            <p className={styles.settingsSectionDesc}>
              {t(
                'settings.classification.desc',
                undefined,
                'Control how test files, generated artifacts, and lightweight architectural zones are matched.',
              )}
            </p>
          </div>
        </div>

        <div className={styles.settingsCard}>
          {/* Row 1: Test file globs */}
          <div className={styles.settingsRowStacked}>
            <div className={styles.globRowTop}>
              <div className={styles.settingsRowInfo}>
                <div className={styles.settingsRowTitleLine}>
                  <label htmlFor="quality-add-test-glob" className={styles.settingsRowLabel}>
                    {t('settings.classification.testGlobs', undefined, 'Test file globs')}
                  </label>
                  <UITag variant="neutral">
                    {t('settings.classification.globsCount', {
                      count: classification.testGlobs.length,
                    })}
                  </UITag>
                </div>
                <p className={styles.settingsRowHint}>
                  {t(
                    'settings.classification.testGlobsHint',
                    undefined,
                    'Matched files count toward test lines and test file budgets.',
                  )}
                </p>
              </div>

              <div className={styles.globInputRow}>
                <div className={styles.globInputGrow}>
                  <UIInput
                    id="quality-add-test-glob"
                    aria-label={t('settings.classification.testGlobs', undefined, 'Test file globs')}
                    value={newTestGlob}
                    onChange={setNewTestGlob}
                    spellCheck={false}
                    placeholder={t(
                      'settings.classification.testGlobPlaceholder',
                      undefined,
                      'e.g. **/*.spec.ts',
                    )}
                    onPressEnter={() => handleAddGlob('testGlobs', newTestGlob)}
                  />
                </div>
                <UIButton
                  variant="default"
                  disabled={!newTestGlob.trim()}
                  onClick={() => handleAddGlob('testGlobs', newTestGlob)}
                >
                  {t('common.add', undefined, 'Add')}
                </UIButton>
              </div>
            </div>

            {classification.testGlobs.length > 0 && (
              <div className={styles.tagCloud}>
                {classification.testGlobs.map((glob) => (
                  <UITag
                    key={glob}
                    variant="neutral"
                    closable
                    onClose={() => handleRemoveGlob('testGlobs', glob)}
                  >
                    <span className={styles.monoText}>{glob}</span>
                  </UITag>
                ))}
              </div>
            )}
          </div>

          {/* Row 2: Ignored paths & generated globs (with clean overflow collapse) */}
          <div className={styles.settingsRowStacked}>
            <div className={styles.globRowTop}>
              <div className={styles.settingsRowInfo}>
                <div className={styles.settingsRowTitleLine}>
                  <label htmlFor="quality-add-ignore-glob" className={styles.settingsRowLabel}>
                    {t(
                      'settings.classification.ignoreGlobs',
                      undefined,
                      'Ignored paths & generated globs',
                    )}
                  </label>
                  <UITag variant="neutral">
                    {t('settings.classification.globsCount', {
                      count: classification.ignoreGlobs.length,
                    })}
                  </UITag>
                </div>
                <p className={styles.settingsRowHint}>
                  {t(
                    'settings.classification.ignoreGlobsHint',
                    undefined,
                    'Excluded from line counts, hotspots, and diff guardrails.',
                  )}
                </p>
              </div>

              <div className={styles.globInputRow}>
                <div className={styles.globInputGrow}>
                  <UIInput
                    id="quality-add-ignore-glob"
                    aria-label={t(
                      'settings.classification.ignoreGlobs',
                      undefined,
                      'Ignored paths & generated globs',
                    )}
                    value={newIgnoreGlob}
                    onChange={setNewIgnoreGlob}
                    spellCheck={false}
                    placeholder={t(
                      'settings.classification.ignoreGlobPlaceholder',
                      undefined,
                      'e.g. **/*.generated.ts',
                    )}
                    onPressEnter={() => handleAddGlob('ignoreGlobs', newIgnoreGlob)}
                  />
                </div>
                <UIButton
                  variant="default"
                  disabled={!newIgnoreGlob.trim()}
                  onClick={() => handleAddGlob('ignoreGlobs', newIgnoreGlob)}
                >
                  {t('common.add', undefined, 'Add')}
                </UIButton>
              </div>
            </div>

            {classification.ignoreGlobs.length > 0 && (
              <div className={styles.tagCloud}>
                {visibleIgnoreGlobs.map((glob) => (
                  <UITag
                    key={glob}
                    variant="neutral"
                    closable
                    onClose={() => handleRemoveGlob('ignoreGlobs', glob)}
                  >
                    <span className={styles.monoText}>{glob}</span>
                  </UITag>
                ))}
                {canCollapseIgnoreGlobs && (
                  <UIButton
                    variant="text"
                    size="small"
                    onClick={() => setShowAllIgnoreGlobs((prev) => !prev)}
                  >
                    {showAllIgnoreGlobs
                      ? t('settings.classification.collapseGlobs', undefined, 'Show fewer')
                      : t('settings.classification.showAllGlobs', {
                          count: classification.ignoreGlobs.length,
                        })}
                  </UIButton>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className={styles.settingsSectionBlock}>
        <div className={styles.settingsSectionHeaderRow}>
          <div className={styles.settingsSectionHeadText}>
            <h2 className={styles.settingsSectionTitle}>
              {t(
                'settings.classification.zonesTitle',
                undefined,
                'Fallback architectural zones (plugins.quality)',
              )}
            </h2>
            <p className={styles.settingsSectionDesc}>
              {t(
                'settings.classification.zonesHint',
                undefined,
                'Evaluated by the built-in polyglot import scanner whenever kb-devkit is not present in the repository.',
              )}
            </p>
          </div>
          <UIButton
            variant="default"
            size="small"
            onClick={() => setZoneDrawerOpen(true)}
          >
            {t('settings.classification.addZone', undefined, 'Add zone')}
          </UIButton>
        </div>

        <div className={styles.settingsCard}>
          {zones.length === 0 ? (
            <div className={styles.settingsEmptyRow}>
              {devkitActive && (
                <span className={styles.settingsRowLabel}>
                  {t(
                    'settings.classification.devkitActiveNote',
                    undefined,
                    'kb-devkit (devkit.yaml) currently governs workspace architectural layers.',
                  )}
                </span>
              )}
              <span>
                {t(
                  'settings.classification.zonesEmpty',
                  undefined,
                  'No fallback zones configured in plugins.quality.',
                )}
              </span>
            </div>
          ) : (
            zones.map((zone) => (
              <div key={zone.id} className={styles.settingsRow}>
                <div className={styles.settingsRowInfo}>
                  <div className={styles.settingsRowTitleLine}>
                    <span className={styles.settingsRowLabel}>{`${zone.label} (${zone.id})`}</span>
                    <UITag variant="neutral">
                      {t('architecture.stack.layerLabel', { layer: zone.layer ?? 0 })}
                    </UITag>
                    {zone.isolateSiblings && (
                      <UITag variant="neutral">
                        {t('architecture.stack.isolatedSiblings', undefined, 'Isolated siblings')}
                      </UITag>
                    )}
                    {zone.forbidNodeBuiltins && (
                      <UITag variant="neutral">
                        {t('architecture.stack.noNodeBuiltins', undefined, 'No Node built-ins')}
                      </UITag>
                    )}
                  </div>
                  <span className={styles.settingsRowMetaMono}>
                    {zone.globs.join(', ')}
                  </span>
                </div>
                <div className={styles.settingsRowControls}>
                  <UIButton
                    variant="text"
                    size="small"
                    className={styles.mutedRemoveBtn}
                    onClick={() =>
                      onChangeZones((prev) => prev.filter((z) => z.id !== zone.id))
                    }
                  >
                    {t('common.remove', undefined, 'Remove')}
                  </UIButton>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <UIDrawer
        open={zoneDrawerOpen}
        width={420}
        mobileBottomSheet
        onClose={() => setZoneDrawerOpen(false)}
        title={t(
          'settings.classification.zoneDrawerTitle',
          undefined,
          'Add fallback architectural zone',
        )}
        footer={
          <div className={styles.drawerFooterBar}>
            <UIButton variant="default" onClick={() => setZoneDrawerOpen(false)}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              disabled={!zoneIdInput.trim() || !zoneGlobsInput.trim()}
              onClick={handleCreateZone}
            >
              {t('common.add', undefined, 'Add')}
            </UIButton>
          </div>
        }
      >
        <div className={styles.drawerStack}>
          <UIField
            label={t('settings.classification.zoneId', undefined, 'Zone ID')}
            htmlFor="zone-id-input"
            required
          >
            <UIInput
              id="zone-id-input"
              value={zoneIdInput}
              onChange={setZoneIdInput}
              spellCheck={false}
              placeholder="core"
            />
          </UIField>
          <UIField
            label={t('settings.classification.zoneLabel', undefined, 'Display label')}
            htmlFor="zone-label-input"
            required
          >
            <UIInput
              id="zone-label-input"
              value={zoneLabelInput}
              onChange={setZoneLabelInput}
              placeholder={t(
                'settings.classification.zoneLabelPlaceholder',
                undefined,
                'Core',
              )}
            />
          </UIField>
          <UIField
            label={t(
              'settings.classification.zoneLayer',
              undefined,
              'Topological layer (0 = foundation)',
            )}
            htmlFor="zone-layer-input"
          >
            <UIInputNumber
              id="zone-layer-input"
              min={0}
              max={20}
              step={1}
              value={zoneLayerInput}
              onChange={(val) => {
                if (typeof val === 'number') {
                  setZoneLayerInput(val);
                }
              }}
            />
          </UIField>
          <UIField
            label={t(
              'settings.classification.zoneGlobs',
              undefined,
              'Directory or package globs (comma-separated)',
            )}
            htmlFor="zone-globs-input"
            required
          >
            <UIInput
              id="zone-globs-input"
              value={zoneGlobsInput}
              onChange={setZoneGlobsInput}
              spellCheck={false}
              placeholder="packages/core/**"
            />
          </UIField>
          <UIField
            label={t(
              'settings.classification.zoneAllowOnly',
              undefined,
              'Allowed target zone IDs (comma-separated, optional)',
            )}
            htmlFor="zone-allow-input"
          >
            <UIInput
              id="zone-allow-input"
              value={zoneAllowInput}
              onChange={setZoneAllowInput}
              spellCheck={false}
              placeholder="core, shared"
            />
          </UIField>
          <UISwitch
            checked={zoneIsolateInput}
            onChange={setZoneIsolateInput}
            label={t(
              'settings.classification.zoneIsolate',
              undefined,
              'Isolate sibling packages inside this zone',
            )}
          />
          <UISwitch
            checked={zoneNoNodeInput}
            onChange={setZoneNoNodeInput}
            label={t(
              'settings.classification.zoneNoNode',
              undefined,
              'Forbid Node.js built-in imports (node:*)',
            )}
          />
        </div>
      </UIDrawer>
    </React.Fragment>
  );
}
