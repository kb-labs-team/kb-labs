import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { ArrowRight, ArrowUpRight } from 'lucide-react';
import { getFullDocsNavigation, type DocLocale } from '@/lib/resolved-docs';
import { DocsBodyWrapper, DocsDrawerProvider } from './DocsBodyWrapper';
import { DocsHeader } from './DocsHeader';
import { DocsSidebar } from './DocsSidebar';
import { InstallCommandBar } from './InstallCommandBar';
import { OnboardAgentButton } from './OnboardAgentButton';
import layoutStyles from './DocsLayout.module.css';
import s from './DocsHome.module.css';

type Props = {
  locale: string;
};

export async function DocsHome({ locale }: Props) {
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const t = await getTranslations('home');
  const allNav = getFullDocsNavigation(safeLocale);

  const roles = [
    {
      index: '01',
      eyebrow: t('roles.use.eyebrow'),
      title: t('roles.use.title'),
      desc: t('roles.use.desc'),
      cta: t('roles.use.cta'),
      href: `/${safeLocale}/use/quick-start`,
    },
    {
      index: '02',
      eyebrow: t('roles.build.eyebrow'),
      title: t('roles.build.title'),
      desc: t('roles.build.desc'),
      cta: t('roles.build.cta'),
      href: `/${safeLocale}/build/first-plugin`,
    },
    {
      index: '03',
      eyebrow: t('roles.evaluate.eyebrow'),
      title: t('roles.evaluate.title'),
      desc: t('roles.evaluate.desc'),
      cta: t('roles.evaluate.cta'),
      href: `/${safeLocale}/architecture`,
    },
  ];

  const workflows = [
    {
      cmd: 'kb project add .',
      desc: t('workflows.projectAdd'),
      href: `/${safeLocale}/use/projects`,
    },
    {
      cmd: 'kb mcp config codex',
      desc: t('workflows.mcpConfig'),
      href: `/${safeLocale}/use/plugins-and-mcp`,
    },
    {
      cmd: 'kb mind index update',
      desc: t('workflows.mindIndex'),
      href: `/${safeLocale}/use/semantic-code-search`,
    },
    {
      cmd: 'kb scaffold run plugin',
      desc: t('workflows.scaffoldPlugin'),
      href: `/${safeLocale}/build/first-plugin`,
    },
    {
      cmd: 'kb-create install --preset team-gateway',
      desc: t('workflows.deployTeam'),
      href: `/${safeLocale}/deploy/cloud-and-vps`,
    },
  ];

  const endpoints = [
    {
      code: '/mcp',
      desc: t('endpoints.mcp'),
      href: '/mcp',
    },
    {
      code: '/llms.txt',
      desc: t('endpoints.llms'),
      href: '/llms.txt',
    },
    {
      code: '*.md',
      desc: t('endpoints.markdown'),
      href: `/${safeLocale}/use/quick-start.md`,
    },
  ];

  return (
    <DocsDrawerProvider>
      <div className={layoutStyles.root}>
        <DocsHeader locale={safeLocale} slug={[]} />
        <DocsBodyWrapper sidebar={<DocsSidebar nav={allNav} />} toc={null} hasToc={false}>
        <div className={s.home}>
          <header className={s.hero}>
            <h1 className={s.title}>{t('title')}</h1>
            <p className={s.subtitle}>{t('subtitle')}</p>
            <InstallCommandBar />
            <div className={s.actionsRow}>
              <Link href={`/${safeLocale}/use/quick-start`} className={s.primaryBtn}>
                <span>{t('primaryCta')}</span>
                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </Link>
              <OnboardAgentButton locale={safeLocale} />
            </div>
          </header>

          <section className={s.rolesGrid} aria-label={t('rolesLabel')}>
            {roles.map((role) => (
              <Link key={role.href} href={role.href} className={s.roleCard}>
                <span className={s.roleEyebrow}>
                  <span className={s.roleIndex}>{role.index}</span>
                  <span>{role.eyebrow}</span>
                </span>
                <h2 className={s.roleTitle}>{role.title}</h2>
                <p className={s.roleDesc}>{role.desc}</p>
                <span className={s.roleCta}>
                  <span>{role.cta}</span>
                  <ArrowRight size={14} strokeWidth={1.75} className={s.slideArrow} aria-hidden="true" />
                </span>
              </Link>
            ))}
          </section>

          <section className={s.recipesSection}>
            <h2 className={s.blockTitle}>{t('workflowsHeading')}</h2>
            <div className={s.recipesList}>
              {workflows.map((row) => (
                <Link key={row.cmd} href={row.href} className={s.recipeRow}>
                  <code className={s.recipeCmd}>{row.cmd}</code>
                  <span className={s.recipeDesc}>{row.desc}</span>
                  <ArrowRight size={14} strokeWidth={1.75} className={s.recipeArrow} aria-hidden="true" />
                </Link>
              ))}
            </div>
          </section>

          <section className={s.agentStrip} aria-label={t('endpointsLabel')}>
            {endpoints.map((ep) => (
              <a
                key={ep.code}
                href={ep.href}
                className={s.endpointItem}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span className={s.endpointTop}>
                  <code className={s.endpointCode}>{ep.code}</code>
                  <ArrowUpRight size={14} strokeWidth={1.75} className={s.endpointIcon} aria-hidden="true" />
                </span>
                <span className={s.endpointDesc}>{ep.desc}</span>
              </a>
            ))}
          </section>
        </div>
      </DocsBodyWrapper>
    </div>
    </DocsDrawerProvider>
  );
}
