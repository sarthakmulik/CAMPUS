import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  CheckCircle2,
  FileText,
  GraduationCap,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react'
import { friendlyMessage } from '../lib/db'
import {
  fetchMyCandidateCareerProfile,
  uploadDefaultProfileResume,
  upsertCandidateCareerProfile,
  validateResumeFile,
  type CandidateCareerProfilePayload,
  type CandidateExperience,
  type CandidateProject,
} from '../lib/careers'

export type CandidateCareerProfilePanelProps = {
  userId: string
  notify: (message: string) => void
}

export function CandidateCareerProfilePanel({
  userId,
  notify,
}: CandidateCareerProfilePanelProps) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<CandidateCareerProfilePayload | null>(null)

  const [headline, setHeadline] = useState('')
  const [skillsInput, setSkillsInput] = useState('')
  const [projects, setProjects] = useState<CandidateProject[]>([])
  const [experience, setExperience] = useState<CandidateExperience[]>([])
  const [portfolioUrl, setPortfolioUrl] = useState('')
  const [githubUrl, setGithubUrl] = useState('')
  const [linkedinUrl, setLinkedinUrl] = useState('')

  const [defaultResumePath, setDefaultResumePath] = useState<string | null>(null)
  const [defaultResumeFilename, setDefaultResumeFilename] = useState<string | null>(null)
  const [defaultResumeMimeType, setDefaultResumeMimeType] = useState<string | null>(null)
  const [defaultResumeSizeBytes, setDefaultResumeSizeBytes] = useState<number | null>(null)

  const [shareEducation, setShareEducation] = useState(true)
  const [shareDepartment, setShareDepartment] = useState(true)
  const [shareGradYear, setShareGradYear] = useState(true)
  const [shareProjects, setShareProjects] = useState(true)
  const [shareExperience, setShareExperience] = useState(true)
  const [shareLinks, setShareLinks] = useState(true)
  const [allowDiscovery, setAllowDiscovery] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const payload = await fetchMyCandidateCareerProfile()
      setData(payload)
      const p = payload?.profile
      if (p) {
        setHeadline(p.headline ?? '')
        setSkillsInput(Array.isArray(p.skills) ? p.skills.join(', ') : '')
        setProjects(Array.isArray(p.projects) ? p.projects : [])
        setExperience(Array.isArray(p.experience) ? p.experience : [])
        setPortfolioUrl(p.default_portfolio_url ?? '')
        setGithubUrl(p.default_github_url ?? '')
        setLinkedinUrl(p.default_linkedin_url ?? '')
        setDefaultResumePath(p.default_resume_path ?? null)
        setDefaultResumeFilename(p.default_resume_filename ?? null)
        setDefaultResumeMimeType(p.default_resume_mime_type ?? null)
        setDefaultResumeSizeBytes(p.default_resume_size_bytes ?? null)
        setShareEducation(p.share_education ?? true)
        setShareDepartment(p.share_department ?? true)
        setShareGradYear(p.share_graduation_year ?? true)
        setShareProjects(p.share_projects ?? true)
        setShareExperience(p.share_experience ?? true)
        setShareLinks(p.share_links ?? true)
        setAllowDiscovery(Boolean(p.allow_recruiter_discovery))
      }
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleResumeUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const err = validateResumeFile(file)
    if (err) {
      notify(err)
      e.target.value = ''
      return
    }
    setUploading(true)
    try {
      const up = await uploadDefaultProfileResume(userId, file)
      setDefaultResumePath(up.path)
      setDefaultResumeFilename(up.filename)
      setDefaultResumeMimeType(up.mimeType)
      setDefaultResumeSizeBytes(up.sizeBytes)
      notify('Default resume uploaded. Click Save Career Profile to store it.')
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setUploading(false)
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      await upsertCandidateCareerProfile({
        headline,
        skills: skillsInput.split(',').map(s => s.trim()).filter(Boolean),
        projects: projects.filter(p => p.title.trim()),
        experience: experience.filter(ex => ex.role.trim() && ex.company.trim()),
        defaultPortfolioUrl: portfolioUrl || null,
        defaultGithubUrl: githubUrl || null,
        defaultLinkedinUrl: linkedinUrl || null,
        defaultResumePath,
        defaultResumeFilename,
        defaultResumeMimeType,
        defaultResumeSizeBytes,
        shareEducation,
        shareDepartment,
        shareGraduationYear: shareGradYear,
        shareProjects,
        shareExperience,
        shareLinks,
        allowRecruiterDiscovery: allowDiscovery,
      })
      notify('Candidate career profile saved with your sharing settings.')
      await load()
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="org-empty">
        <Loader2 size={18} className="spin" /> Loading career profile...
      </div>
    )
  }

  const edu = data?.education

  return (
    <form className="careers-profile-stack" onSubmit={handleSubmit}>
      {error && (
        <div className="org-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="org-card">
        <div className="careers-org-name-row">
          <GraduationCap size={16} />
          <strong>CAMPUS Academic Record (Verified from Student Profile)</strong>
        </div>
        <p className="org-muted">
          {[
            edu?.college,
            edu?.program,
            edu?.department,
            edu?.graduation_year ? `Class of ${edu.graduation_year}` : null,
            edu?.semester ? `Semester ${edu.semester}` : null,
          ]
            .filter(Boolean)
            .join(' • ') || 'Academic details sync automatically from your student profile.'}
        </p>
      </div>

      <div className="org-card careers-editor-form">
        <h3>Recruitment Profile (Optional)</h3>
        <p className="org-muted">
          Save reusable resume, links, projects, and experience for one-click CAMPUS applications.
          Nothing here is shared publicly without your permission.
        </p>

        <label className="careers-field">
          <span>Headline</span>
          <input
            type="text"
            maxLength={180}
            value={headline}
            onChange={e => setHeadline(e.target.value)}
            placeholder="e.g., Third-Year B.Tech CS • Full-Stack TypeScript & PostgreSQL"
          />
        </label>

        <label className="careers-field">
          <span>Skills (comma-separated)</span>
          <input
            type="text"
            value={skillsInput}
            onChange={e => setSkillsInput(e.target.value)}
            placeholder="TypeScript, React, SQL, Python, Figma"
          />
        </label>

        <label className="careers-field">
          <span>Default Private Resume (PDF, DOC, DOCX — max 10 MB)</span>
          <div className="careers-file-picker">
            <input
              type="file"
              accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={handleResumeUpload}
              disabled={uploading || saving}
            />
            <Upload size={15} />
            <span>
              {uploading
                ? 'Uploading resume...'
                : defaultResumeFilename
                  ? `Stored: ${defaultResumeFilename}`
                  : 'Upload reusable default resume'}
            </span>
          </div>
          {defaultResumeFilename && (
            <small className="careers-resume-tag">
              <FileText size={13} /> Active default: {defaultResumeFilename}
            </small>
          )}
        </label>

        <div className="org-form-grid">
          <label className="careers-field">
            <span>Portfolio URL</span>
            <input
              type="url"
              value={portfolioUrl}
              onChange={e => setPortfolioUrl(e.target.value)}
              placeholder="https://..."
            />
          </label>
          <label className="careers-field">
            <span>GitHub URL</span>
            <input
              type="url"
              value={githubUrl}
              onChange={e => setGithubUrl(e.target.value)}
              placeholder="https://github.com/..."
            />
          </label>
          <label className="careers-field">
            <span>LinkedIn URL</span>
            <input
              type="url"
              value={linkedinUrl}
              onChange={e => setLinkedinUrl(e.target.value)}
              placeholder="https://linkedin.com/in/..."
            />
          </label>
        </div>
      </div>

      {/* Projects */}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h3>Projects</h3>
          <button
            type="button"
            className="org-btn-secondary"
            onClick={() =>
              setProjects(prev => [...prev, { title: '', summary: '', url: '', tech: '' }])
            }
          >
            <Plus size={14} /> Add Project
          </button>
        </div>
        {projects.length === 0 ? (
          <p className="org-muted">Optional: add academic, hackathon, or open-source projects.</p>
        ) : (
          projects.map((proj, idx) => (
            <div key={idx} className="careers-repeat-row">
              <div className="org-form-grid">
                <input
                  type="text"
                  placeholder="Project title"
                  value={proj.title}
                  onChange={e =>
                    setProjects(p => p.map((item, i) => (i === idx ? { ...item, title: e.target.value } : item)))
                  }
                />
                <input
                  type="text"
                  placeholder="Tech stack (optional)"
                  value={proj.tech ?? ''}
                  onChange={e =>
                    setProjects(p => p.map((item, i) => (i === idx ? { ...item, tech: e.target.value } : item)))
                  }
                />
                <input
                  type="url"
                  placeholder="Project / Demo URL (optional)"
                  value={proj.url ?? ''}
                  onChange={e =>
                    setProjects(p => p.map((item, i) => (i === idx ? { ...item, url: e.target.value } : item)))
                  }
                />
              </div>
              <div className="careers-repeat-actions">
                <input
                  type="text"
                  placeholder="Short description of outcome and role..."
                  value={proj.summary}
                  onChange={e =>
                    setProjects(p => p.map((item, i) => (i === idx ? { ...item, summary: e.target.value } : item)))
                  }
                />
                <button
                  type="button"
                  className="org-btn-danger"
                  aria-label="Remove project"
                  onClick={() => setProjects(p => p.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Experience */}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h3>Experience & Internships</h3>
          <button
            type="button"
            className="org-btn-secondary"
            onClick={() =>
              setExperience(prev => [...prev, { role: '', company: '', duration: '', summary: '' }])
            }
          >
            <Plus size={14} /> Add Experience
          </button>
        </div>
        {experience.length === 0 ? (
          <p className="org-muted">Optional: add prior internships, labs, or club leadership roles.</p>
        ) : (
          experience.map((exp, idx) => (
            <div key={idx} className="careers-repeat-row">
              <div className="org-form-grid">
                <input
                  type="text"
                  placeholder="Role title"
                  value={exp.role}
                  onChange={e =>
                    setExperience(list =>
                      list.map((item, i) => (i === idx ? { ...item, role: e.target.value } : item)),
                    )
                  }
                />
                <input
                  type="text"
                  placeholder="Organization / Company"
                  value={exp.company}
                  onChange={e =>
                    setExperience(list =>
                      list.map((item, i) => (i === idx ? { ...item, company: e.target.value } : item)),
                    )
                  }
                />
                <input
                  type="text"
                  placeholder="Duration (e.g., May–Jul 2026)"
                  value={exp.duration}
                  onChange={e =>
                    setExperience(list =>
                      list.map((item, i) => (i === idx ? { ...item, duration: e.target.value } : item)),
                    )
                  }
                />
              </div>
              <div className="careers-repeat-actions">
                <input
                  type="text"
                  placeholder="Key responsibilities or results..."
                  value={exp.summary ?? ''}
                  onChange={e =>
                    setExperience(list =>
                      list.map((item, i) => (i === idx ? { ...item, summary: e.target.value } : item)),
                    )
                  }
                />
                <button
                  type="button"
                  className="org-btn-danger"
                  aria-label="Remove experience"
                  onClick={() => setExperience(list => list.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Granular Sharing & Privacy Controls */}
      <div className="org-card careers-editor-form">
        <div className="careers-org-name-row">
          <Lock size={15} />
          <strong>Privacy & Application Sharing Controls</strong>
        </div>
        <p className="org-muted">
          Choose which optional profile sections are included when you apply to verified roles.
        </p>

        <div className="careers-consent-grid">
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareEducation} onChange={e => setShareEducation(e.target.checked)} />
            <span>Share college & degree program with hiring teams</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareDepartment} onChange={e => setShareDepartment(e.target.checked)} />
            <span>Share department</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareGradYear} onChange={e => setShareGradYear(e.target.checked)} />
            <span>Share graduation year</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareProjects} onChange={e => setShareProjects(e.target.checked)} />
            <span>Include saved projects</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareExperience} onChange={e => setShareExperience(e.target.checked)} />
            <span>Include saved work experience</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={shareLinks} onChange={e => setShareLinks(e.target.checked)} />
            <span>Pre-fill Portfolio, GitHub & LinkedIn links</span>
          </label>
          <label className="careers-checkbox">
            <input type="checkbox" checked={allowDiscovery} onChange={e => setAllowDiscovery(e.target.checked)} />
            <span>Allow verified campus placement cells to invite me to drives (opt-in)</span>
          </label>
        </div>

        <button type="submit" className="org-btn-primary" disabled={saving || uploading}>
          {saving ? (
            <>
              <Loader2 size={15} className="spin" /> Saving...
            </>
          ) : (
            <>
              <CheckCircle2 size={15} /> Save Career Profile
            </>
          )}
        </button>
      </div>
    </form>
  )
}
