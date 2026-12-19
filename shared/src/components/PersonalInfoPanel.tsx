import { InterviewReveal } from './InterviewReveal';
import { t } from '../i18n';
import { SyncBadge } from './SyncBadge';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useComponentReady } from '../stores/components';
import type { OpenComponentSettings } from '../services/componentSettingsTargets';
import { componentPresentation } from '../../electron/contracts/components';
import { usePreparation } from '../stores/preparation';
import { localKnowledge, type KnowledgeBase } from '../services/knowledge';
import {
  profileLabels,
  profileProposalStale,
  type PersonalInfo,
  type ProfileChanges,
} from '../../electron/contracts/profile';
import { Button } from './ui/button';
import { ConfirmDeleteButton } from './ui/confirm-delete-button';
import { ChoiceMenu } from './ui/choice-menu';
import { Modal } from './ui/modal';
import { Check, X, Edit, ChevronRight, Save, Refresh, ArrowUpRight } from './icons';
import { ProfileValue } from './ProfileProposal';
import { PlainTextContent } from './PlainTextContent';

const interviewLanguages = [
  '简体中文',
  '繁體中文',
  'English',
  '日本語',
  '한국어',
  'Deutsch',
  'Français',
  'Español',
  'Português',
  'Русский',
];

const basicInfo = (info: PersonalInfo) => ({
  name: info.name,
  language: info.language || '简体中文',
});
// Wait for the disclosure and the error row to finish opening before checking the scroll edge.
function revealKnowledgeError(section: HTMLDetailsElement | null) {
  if (!section?.open) return;
  const alert = section.querySelector<HTMLElement>('[data-open="true"] [role="alert"]');
  if (!alert) return;
  const transitions = section.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSTransition);
  void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
    if (section.open && alert.isConnected && !alert.closest('[inert]'))
      alert.scrollIntoView({ block: 'nearest' });
  });
}

export function PersonalInfoPanel({
  open,
  pageVisible,
  onDirtyChange,
  onErrorChange,
  onComponentSettings,
  resizeHandle,
}: {
  onComponentSettings?: OpenComponentSettings;
  open: boolean;
  pageVisible: boolean;
  onDirtyChange?(dirty: boolean): void;
  onErrorChange?(error: string | null): void;
  resizeHandle?: ReactNode;
}) {
  const state = usePreparation();
  // Leaving the page suspends the drawer without closing it or replaying its entrance.
  const active = open && pageVisible;
  const panelRef = useRef<HTMLElement>(null);
  const [basic, setBasic] = useState(() => basicInfo(state.info));
  const base = useRef(basicInfo(state.info));
  const dirty = JSON.stringify(basic) !== JSON.stringify(base.current);
  const conflict = JSON.stringify(basicInfo(state.info)) !== JSON.stringify(base.current);
  const [editor, setEditor] = useState<{
    field: 'background' | 'jobDescription' | 'customInstructions' | 'skills';
    text: string;
    id?: string;
    title?: string;
    base: PersonalInfo;
  } | null>(null);
  const edit = (
    field: 'background' | 'jobDescription' | 'customInstructions' | 'skills',
    id?: string,
  ) => {
    const skill =
      field === 'skills' ? state.info.skills?.find((item) => item.id === id) : undefined;
    setEditor({
      base: structuredClone(state.info),
      field,
      id,
      text: field === 'skills' ? skill?.content || '' : state.info[field] || '',
      title: skill?.title,
    });
    setError(null);
  };
  const submitEdit = () => {
    if (!editor) return;
    const changes: ProfileChanges =
      editor.field === 'skills'
        ? {
            skills: (state.info.skills ?? []).map((item) =>
              item.id === editor.id
                ? { ...item, title: editor.title || '', content: editor.text }
                : item,
            ),
          }
        : { [editor.field]: editor.text };
    if (profileProposalStale(state.info, editor.base, changes)) {
      setError('资料已有更新，请取消后重新编辑，避免覆盖新内容。');
      return;
    }
    if (state.updateInfo(changes)) {
      setEditor(null);
      setError(null);
    } else setError(usePreparation.getState().error);
  };
  const ragReady = useComponentReady('rag');
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteInfo = (changes: Partial<PersonalInfo>) => {
    const saved = state.updateInfo(changes);
    // The initiating control reports this failure inside the drawer.
    setDeleteError(saved ? null : usePreparation.getState().error);
    return saved;
  };
  const selectionRevision = useRef(0);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [basesError, setBasesError] = useState<string | null>(null);
  const [loadedBases, setLoadedBases] = useState(false);
  useEffect(() => {
    if (JSON.stringify(basic) === JSON.stringify(base.current)) {
      const next = basicInfo(state.info);
      base.current = next;
      setBasic(next);
    }
  }, [state.info]);
  useEffect(() => {
    onDirtyChange?.(dirty || !!editor);
  }, [dirty, editor, onDirtyChange]);
  useEffect(() => {
    const reported = [error, deleteError, selectionError].includes(state.error);
    onErrorChange?.(reported ? state.error : null);
  }, [error, deleteError, selectionError, state.error, onErrorChange]);
  useEffect(() => {
    if (!active) {
      setLoadedBases(false);
      return;
    }
    let revision = 0;
    const load = () => {
      const request = ++revision;
      void localKnowledge
        .listBases()
        .then((value) => {
          if (request === revision) {
            setBases(value.filter((item) => item.id !== 'personal-resume'));
            setLoadedBases(true);
            setBasesError(null);
          }
        })
        .catch(() => {
          if (request === revision) {
            setLoadedBases(false);
            setBasesError('无法读取知识库列表，请重试。');
          }
        });
    };
    const onSync = (event: Event) => {
      if ((event as CustomEvent).detail === 'base') load();
    };
    load();
    window.addEventListener('focus', load);
    window.addEventListener('voxcue-sync-applied', onSync);
    return () => {
      revision++;
      window.removeEventListener('focus', load);
      window.removeEventListener('voxcue-sync-applied', onSync);
    };
  }, [active]);
  const selectedKnown = !!state.selectedKnowledgeBaseId &&
    bases.some((item) => item.id === state.selectedKnowledgeBaseId);
  const selectedMissing = loadedBases && !!state.selectedKnowledgeBaseId && !selectedKnown;
  const knowledgeSection = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (active && (selectionError || basesError || selectedMissing))
      revealKnowledgeError(knowledgeSection.current);
  }, [active, selectionError, basesError, selectedMissing]);
  const languages = [
    ...interviewLanguages,
    ...(!interviewLanguages.includes(basic.language) ? [basic.language] : []),
  ];
  const completed = [
    state.info.background,
    state.info.jobDescription,
    state.info.customInstructions?.length,
    selectedKnown,
    state.info.skills?.length,
  ].filter(Boolean).length;
  const renderEditor = () =>
    active && editor ? (
      <Modal
        title={t('编辑{0}', [t(profileLabels[editor.field])])}
        className="profile-edit-dialog"
        onClose={() => {
          setEditor(null);
          setError(null);
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitEdit();
          }}
        >
          {editor!.field === 'skills' && (
            <label className="field-label">
              {t('技能名称')}
              <input
                aria-label={t('技能名称')}
                value={editor.title || ''}
                maxLength={80}
                onChange={(event) => setEditor({ ...editor, title: event.target.value })}
              />
            </label>
          )}
          <label className="field-label">
            {editor!.field === 'skills'
              ? t('技能内容')
              : editor!.field === 'customInstructions'
                ? t('自定义指令内容')
                : t('内容')}
            <textarea
              data-autofocus
              aria-label={
                editor!.field === 'skills'
                  ? t('技能内容')
                  : editor!.field === 'customInstructions'
                    ? t('自定义指令内容')
                    : t('内容')
              }
              className="profile-editor-input"
              rows={6}
              maxLength={
                editor!.field === 'skills'
                  ? 6000
                  : editor!.field === 'customInstructions'
                    ? 16384
                    : 10000
              }
              value={editor!.text}
              onChange={(event) => setEditor({ ...editor!, text: event.target.value })}
            />
          </label>
          <InterviewReveal resizeKey={error ?? ''}>
            {error ? (
              <p role="alert" className="danger-text">
                {t(error)}
              </p>
            ) : null}
          </InterviewReveal>
          <div className="dialog-footer">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setEditor(null);
                setError(null);
              }}
            >
              <X size={16} />
              {t('取消')}
            </Button>
            <Button
              type="submit"
              disabled={
                editor!.field === 'skills' && (!editor.text.trim() || !editor.title?.trim())
              }
            >
              <Save size={16} />
              {t('保存')}
            </Button>
          </div>
        </form>
      </Modal>
    ) : null;
  return (
    <>
      <aside
        id="personal-info-panel"
        ref={panelRef}
        className="personal-panel personal-info-v2"
        data-open={open}
        inert={!active}
        aria-hidden={!active}
        aria-label={t('个人信息')}
      >
        {resizeHandle}
        <header>
          <div>
            <h2 className="sync-title">
              {t('个人信息')}
              <SyncBadge itemKey="profile:main" label={t('个人信息')} />
            </h2>
            <small>
              {completed}
              {t('/5 已添加')}
            </small>
          </div>
        </header>
        <div className="personal-panel-scroll">
          <div className="profile-overview" aria-label={t('资料概览')}>
            {[
              { label: t('简历'), ready: !!state.info.background },
              { label: t('职位描述'), ready: !!state.info.jobDescription },
              {
                label: t('自定义指令'),
                ready: !!state.info.customInstructions?.length,
              },
              {
                label: t('面试知识库'),
                ready: selectedKnown,
              },
              { label: t('技能'), ready: !!state.info.skills?.length },
            ].map((item) => (
              <span
                key={item.label}
                className={item.ready ? 'is-ready' : ''}
                aria-label={t('{0}：{1}', [t(item.label), t(item.ready ? '已添加' : '未添加')])}
              >
                {item.ready ? (
                  <Check size={14} />
                ) : (
                  <span className="profile-empty-circle" aria-hidden="true" />
                )}
                {t(item.label)}
              </span>
            ))}
          </div>
          <section className="profile-section" aria-label={t('基本信息')}>
            <h3>{t('姓名与面试语言')}</h3>
            <form
              id="personal-info-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (conflict) {
                  setError('基本信息已有更新，请载入最新内容后继续编辑。');
                  return;
                }
                if (state.updateInfo(basic)) {
                  const next = basicInfo(usePreparation.getState().info);
                  base.current = next;
                  setBasic(next);
                  setError(null);
                } else setError(usePreparation.getState().error);
              }}
            >
              <label className="field-label">
                {t('姓名')}
                <input
                  value={basic.name}
                  maxLength={60}
                  placeholder={t('你的名字')}
                  onChange={(event) => setBasic({ ...basic, name: event.target.value })}
                />
              </label>
              <div className="field-label">
                {t('面试语言')}
                <ChoiceMenu
                  label={t('面试语言')}
                  value={basic.language}
                  options={languages.map((value) => ({ value, label: value }))}
                  onChange={(language) => setBasic({ ...basic, language })}
                />
              </div>
            </form>
          </section>
          {(['background', 'jobDescription', 'customInstructions'] as const).map((field) => (
            <details
              className="profile-section profile-disclosure"
              key={field}
              aria-label={t(profileLabels[field])}
            >
              <summary className="profile-section-heading">
                <h3>{t(profileLabels[field])}</h3>
                <span className="disclosure-chevron">
                  <ChevronRight size={16} />
                </span>
                {field !== 'customInstructions' && (
                  <span className="neutral-badge">{t('AI 摘要')}</span>
                )}
              </summary>
              <div className="profile-summary">
                {state.info[field] ? (
                  <ProfileValue value={state.info[field]} />
                ) : (
                  <p className="empty-inline">
                    {field === 'background'
                      ? t('尚未添加简历摘要')
                      : field === 'jobDescription'
                        ? t('尚未添加职位描述摘要')
                        : t('尚未添加自定义指令')}
                  </p>
                )}
              </div>
              <div className="profile-section-actions">
                <Button
                  variant="ghost"
                  size="icon"
                  className="action-icon-button"
                  aria-label={t('编辑')}
                  disabled={state.streaming}
                  onClick={() => edit(field)}
                >
                  <Edit size={14} />
                </Button>
                <ConfirmDeleteButton
                  inlineError
                  iconSize={14}
                  target={t(profileLabels[field])}
                  active={active && !editor}
                  revision={state.info[field]}
                  disabled={!state.info[field]}
                  onConfirm={() => deleteInfo({ [field]: '' })}
                />
              </div>
              {field === 'background' && state.resume && (
                <small className="legacy-resume">
                  {t('已保留原件：')}
                  {state.resume.name}
                </small>
              )}
            </details>
          ))}
          <details
            ref={knowledgeSection}
            className="profile-section profile-disclosure"
            aria-label={t('面试知识库')}
            onToggle={event => revealKnowledgeError(event.currentTarget)}
          >
            <summary className="profile-section-heading">
              <h3>{t('面试知识库')}</h3>
              <span className="disclosure-chevron">
                <ChevronRight size={16} />
              </span>
            </summary>
            <div className="profile-knowledge-controls">
              <ChoiceMenu
                label={t('面试知识库')}
                disabled={(!loadedBases || !ragReady) && !state.selectedKnowledgeBaseId}
                value={state.selectedKnowledgeBaseId ?? ''}
                displayLabel={state.selectedKnowledgeBaseId && !loadedBases && !selectedKnown
                  ? t(basesError ? '暂不可用' : '正在读取…') : undefined}
                options={[
                  { value: '', label: t('不使用知识库') },
                  ...(selectedMissing
                    ? [{ value: state.selectedKnowledgeBaseId!, label: t('所选知识库已不可用'), disabled: true }]
                    : []),
                  ...bases.map((item) => ({ value: item.id, label: item.name, disabled: !loadedBases || !ragReady })),
                ]}
                onChange={(id) => {
                  const revision = ++selectionRevision.current;
                  setSelectionError(null);
                  void state.selectKnowledgeBase(id || null).then((saved) => {
                    if (!saved && revision === selectionRevision.current)
                      setSelectionError(usePreparation.getState().error);
                  });
                }}
              />
              <InterviewReveal>
                {!ragReady ? (
                  <div className="profile-knowledge-help">
                    <p>{t('{0}尚未就绪', [t(componentPresentation.rag.label)])}</p>
                    {onComponentSettings && (
                      <Button variant="ghost" onClick={() => onComponentSettings({ required: ['rag'] })}>
                        {t('前往设置')}
                        <ArrowUpRight size={14} />
                      </Button>
                    )}
                  </div>
                ) : null}
              </InterviewReveal>
              <InterviewReveal resizeKey={selectionError || basesError || (selectedMissing ? 'missing' : '')}>
                {(selectionError || basesError || selectedMissing) ? (
                  <p role="alert" className="danger-text">
                    {t(selectionError || basesError || '所选知识库已删除，请重新选择或选择不使用。')}
                  </p>
                ) : null}
              </InterviewReveal>
            </div>
          </details>
          <details className="profile-section profile-disclosure" aria-label={t('面试技能')}>
            <summary className="profile-section-heading">
              <h3>{t('技能')}</h3>
              <span className="disclosure-chevron">
                <ChevronRight size={16} />
              </span>
              <span>{state.info.skills?.length ?? 0}/10</span>
            </summary>
            {(state.info.skills ?? []).map((item) => (
              <details className="profile-entry" key={item.id}>
                <summary>
                  <PlainTextContent content={item.title} inline />
                  <span className="disclosure-chevron">
                    <ChevronRight size={14} />
                  </span>
                </summary>
                <div>
                  <ProfileValue value={[item]} hideTitle />
                  <div className="profile-section-actions">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="action-icon-button"
                      aria-label={t('编辑')}
                      onClick={() => edit('skills', item.id)}
                    >
                      <Edit size={14} />
                    </Button>
                    <ConfirmDeleteButton
                      inlineError
                      iconSize={14}
                      target={t('技能：') + item.title}
                      active={active && !editor}
                      revision={JSON.stringify(item)}
                      aria-label={t('删除技能：') + item.title}
                      onConfirm={() =>
                        deleteInfo({
                          skills: (usePreparation.getState().info.skills ?? []).filter(
                            (entry) => entry.id !== item.id,
                          ),
                        })
                      }
                    />
                  </div>
                </div>
              </details>
            ))}
            {!state.info.skills?.length && <p className="empty-inline">{t('尚未添加技能')}</p>}
          </details>
        </div>
        <InterviewReveal className="personal-save-notice">
          {(dirty || conflict || (error && !editor)) ? (
            <footer className="personal-save-bar">
              {(dirty || conflict) && (
                <span role="status">{t(conflict ? '基本信息已有更新' : '基本信息有未保存修改')}</span>
              )}
              <InterviewReveal resizeKey={error ?? ''}>
                {error ? (
                  <p role="alert" className="danger-text">
                    {t(error)}
                  </p>
                ) : null}
              </InterviewReveal>
              <div className="personal-save-actions">
                {(dirty || conflict) && (
                  <Button
                    motionKey={conflict}
                    variant="ghost"
                    onClick={() => {
                      const next = basicInfo(state.info);
                      base.current = next;
                      setBasic(next);
                      setError(null);
                    }}
                  >
                    {conflict ? <Refresh size={16} /> : <X size={16} />}
                    {conflict ? t('载入最新资料') : t('取消')}
                  </Button>
                )}
                <Button form="personal-info-form" type="submit" disabled={!dirty || conflict}>
                  <Save size={16} />
                  {t('保存')}
                </Button>
              </div>
            </footer>
          ) : null}
        </InterviewReveal>
      </aside>
      {renderEditor()}
    </>
  );
}
