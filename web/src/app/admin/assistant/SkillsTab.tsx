import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, ExternalLink, Loader2, Plus } from 'lucide-react';
import { api } from '../../api';
import { useToast } from '../../ui/Toast';

export function SkillsTab() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const skillsQuery = useQuery({
    queryKey: ['team-skills'],
    queryFn: () => api.listTeamSkills(),
  });
  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
  });

  const [showNew, setShowNew] = useState(false);
  const [title, setTitle] = useState('');
  const [spaceSlug, setSpaceSlug] = useState('');

  const spaces = spacesQuery.data?.spaces ?? [];
  const selectedSpace = spaceSlug || spaces[0]?.slug || '';

  const createSkillMut = useMutation({
    mutationFn: async () => {
      const target = selectedSpace;
      if (!target) throw new Error('Select a space first');
      const cleanTitle = title.trim();
      const body = `---\ntags:\n  - skill\n---\n\n# ${cleanTitle}\n\n## When to use\n\nDescribe when Orbia AI should follow this skill.\n\n## Workflow\n\n1. Step one\n2. Step two\n`;
      const created = await api.createPage({ space: target, parentPath: '', title: cleanTitle, kind: 'doc' });
      await api.updatePage(created.id, { markdown: body });
      return { space: target, pageId: created.id };
    },
    onSuccess: ({ space, pageId }) => {
      void qc.invalidateQueries({ queryKey: ['team-skills'] });
      setShowNew(false);
      setTitle('');
      toast('Skill page created', 'info');
      navigate(`/s/${encodeURIComponent(space)}/p/${encodeURIComponent(pageId)}`);
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to create skill'),
  });

  const skills = skillsQuery.data?.items ?? [];

  return (
    <section className="max-w-3xl space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Team Skills</h2>
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            Any wiki page tagged <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">skill</code> automatically becomes a reusable instruction guide for Orbia AI (via <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">list_skills</code> / <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">get_skill</code>) and external MCP clients.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowNew((v) => !v)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
        >
          <Plus size={13} />
          New Skill
        </button>
      </div>

      {showNew && (
        <div className="rounded-xl border border-neutral-200 bg-neutral-50/70 p-4 dark:border-neutral-800 dark:bg-neutral-900/50">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">Skill Title</label>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Lody Coding Workflow"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">Space</label>
              <select
                value={selectedSpace}
                onChange={(e) => setSpaceSlug(e.target.value)}
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              >
                {spaces.map((s) => (
                  <option key={s.slug} value={s.slug}>
                    {s.name} ({s.slug})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowNew(false)}
              className="rounded-lg px-3 py-1.5 text-xs text-neutral-500 hover:bg-neutral-200/60 dark:hover:bg-neutral-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!title.trim() || !selectedSpace || createSkillMut.isPending}
              onClick={() => createSkillMut.mutate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50 dark:bg-white dark:text-neutral-900"
            >
              {createSkillMut.isPending && <Loader2 size={13} className="animate-spin" />}
              Create & Edit
            </button>
          </div>
        </div>
      )}

      {skillsQuery.isPending ? (
        <div className="py-8 text-center text-xs text-neutral-400">Loading skills…</div>
      ) : skills.length === 0 ? (
        <div className="rounded-xl border border-dashed border-neutral-200 p-8 text-center dark:border-neutral-800">
          <BookOpen size={20} className="mx-auto mb-2 text-neutral-400" />
          <p className="text-sm font-medium text-neutral-700 dark:text-neutral-300">No team skills yet</p>
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            Create a skill above, or tag any existing page with <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">skill</code>.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {skills.map((skill) => (
            <Link
              key={skill.id}
              to={`/s/${encodeURIComponent(skill.space)}/p/${encodeURIComponent(skill.id)}`}
              className="flex items-start justify-between gap-3 rounded-xl border border-neutral-200 bg-white p-3.5 transition-colors hover:border-neutral-300 hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900/40 dark:hover:border-neutral-700"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">{skill.name}</span>
                  <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                    {skill.space}
                  </span>
                </div>
                {skill.description && (
                  <p className="mt-1 line-clamp-2 text-xs text-neutral-500 dark:text-neutral-400">{skill.description}</p>
                )}
              </div>
              <ExternalLink size={14} className="mt-0.5 shrink-0 text-neutral-400" />
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
