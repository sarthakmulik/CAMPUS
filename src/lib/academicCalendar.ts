/**
 * Indian College Academic Schedule & Immutability Helpers.
 *
 * Across AICTE, UGC, SPPU, Mumbai University, VTU, NITs, IITs & Indian
 * colleges, academic years run in two halves:
 *   - Odd Semester  (Sem 1, 3, 5, 7, 9): Jul 1 – Dec 31 IST
 *   - Even Semester (Sem 2, 4, 6, 8, 10): Jan 1 – Jun 30 IST
 *
 * Once a student feeds their college and academic details once, college stays
 * strictly locked for campus data isolation, academic fields become read-only,
 * and semester/year advance automatically on every Jan 1 and Jul 1 (IST).
 */

export type IndianTermKind = 'odd' | 'even'

export type AcademicProfileLike = {
  college_id?: string | null
  campus_id?: string | null
  department_id?: string | null
  department?: string | null
  academic_program_id?: string | null
  course?: string | null
  year_of_study?: number | null
  semester?: number | null
  academic_declared_at?: string | null
  academic_anchor_year?: number | null
  academic_anchor_semester?: number | null
  onboarding_completed_at?: string | null
  college_declared_at?: string | null
  academic?: {
    programName?: string | null
    programLevel?: string | null
  } | null
}

export type AcademicLockState = {
  collegeLocked: boolean
  departmentLocked: boolean
  courseLocked: boolean
  yearLocked: boolean
  semesterLocked: boolean
  /** True when all required academic fields are locked and nothing remains editable. */
  allLocked: boolean
  hasAnyEditableAcademic: boolean
}

export type IndianTermInfo = {
  termIndex: number
  termKind: IndianTermKind
  termLabel: string
  nextTransitionLabel: string
}

export type AcademicProgress = {
  hasSchedule: boolean
  initialYear: number | null
  initialSemester: number | null
  effectiveYear: number | null
  effectiveSemester: number | null
  totalSemesters: number
  termsElapsed: number
  isCompleted: boolean
  termLabel: string
  nextTransitionLabel: string
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

/** Extract IST (UTC+5:30) calendar year and 1-based month safely across devices. */
export function toIstYearMonth(input: Date | string | number): { year: number; month: number } {
  const ms = input instanceof Date ? input.getTime() : typeof input === 'number' ? input : Date.parse(input)
  const safeMs = Number.isFinite(ms) ? ms : Date.now()
  const shifted = new Date(safeMs + IST_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
  }
}

/**
 * Monotonic half-year term index in India:
 *   Jan–Jun (Even) = (year - 2000) * 2
 *   Jul–Dec (Odd)  = (year - 2000) * 2 + 1
 */
export function academicTermIndex(input: Date | string | number): number {
  const { year, month } = toIstYearMonth(input)
  return (year - 2000) * 2 + (month >= 7 ? 1 : 0)
}

export function getIndianTermInfo(input: Date | string | number = new Date()): IndianTermInfo {
  const { year, month } = toIstYearMonth(input)
  const isOdd = month >= 7
  return {
    termIndex: academicTermIndex(input),
    termKind: isOdd ? 'odd' : 'even',
    termLabel: isOdd ? 'Odd Semester (Jul–Dec)' : 'Even Semester (Jan–Jun)',
    nextTransitionLabel: isOdd ? `Jan ${year + 1}` : `Jul ${year}`,
  }
}

export function inferTotalSemesters(opts: {
  course?: string | null
  programLevel?: string | null
  programName?: string | null
  initialYear?: number | null
  initialSemester?: number | null
}): number {
  const norm = `${opts.programName ?? ''} ${opts.course ?? ''}`.trim().toLowerCase()
  const sem = opts.initialSemester ?? 1

  if (
    opts.initialYear === 6
    || opts.programLevel === 'postgraduate'
    || /(^|[^a-z])(m\.?\s?(tech|e|ba|ca|sc|com|pharm|arch|des)|master|postgraduate|llm)([^a-z]|$)/i.test(norm)
  ) {
    return Math.max(4, Math.min(6, sem))
  }

  if (
    /(^|[^a-z])(b\.?\s?arch|ba\s?llb|bba\s?llb|mbbs|bds|pharm\.?\s?d|5[- ]?year)([^a-z]|$)/i.test(norm)
    || sem > 8
  ) {
    return 10
  }

  if (
    /(^|[^a-z])(diploma|bca|bba|b\.?\s?sc|b\.?\s?com|b\.?\s?a|bms|llb)([^a-z]|$)/i.test(norm)
    && opts.initialYear !== 4
    && sem <= 6
  ) {
    return Math.max(6, sem)
  }

  return 8
}

export function getAcademicLockState(
  profile: AcademicProfileLike | null | undefined,
  hasDepartments: boolean,
): AcademicLockState {
  const collegeLocked = Boolean(profile?.college_id)
  const departmentLocked = Boolean(profile?.department_id || profile?.department?.trim())
  const courseLocked = Boolean(profile?.academic_program_id || profile?.course?.trim())
  const yearLocked = Boolean(profile?.year_of_study)
  const semesterLocked = Boolean(profile?.semester)

  const departmentDone = departmentLocked || !hasDepartments
  const allLocked = Boolean(
    collegeLocked && courseLocked && yearLocked && semesterLocked && departmentDone,
  )

  return {
    collegeLocked,
    departmentLocked,
    courseLocked,
    yearLocked,
    semesterLocked,
    allLocked,
    hasAnyEditableAcademic: !allLocked,
  }
}

export function resolveAcademicProgress(
  profile: AcademicProfileLike | null | undefined,
  now: Date | string | number = new Date(),
): AcademicProgress {
  const termInfo = getIndianTermInfo(now)
  const anchorSem = profile?.academic_anchor_semester ?? profile?.semester ?? null
  const anchorYear = profile?.academic_anchor_year ?? profile?.year_of_study ?? null

  if (!anchorSem) {
    return {
      hasSchedule: false,
      initialYear: anchorYear,
      initialSemester: null,
      effectiveYear: anchorYear,
      effectiveSemester: null,
      totalSemesters: inferTotalSemesters({
        course: profile?.course,
        programLevel: profile?.academic?.programLevel,
        programName: profile?.academic?.programName,
        initialYear: anchorYear,
        initialSemester: null,
      }),
      termsElapsed: 0,
      isCompleted: false,
      termLabel: termInfo.termLabel,
      nextTransitionLabel: termInfo.nextTransitionLabel,
    }
  }

  const totalSemesters = inferTotalSemesters({
    course: profile?.course,
    programLevel: profile?.academic?.programLevel,
    programName: profile?.academic?.programName,
    initialYear: anchorYear,
    initialSemester: anchorSem,
  })

  const anchorTimestamp =
    profile?.academic_declared_at
    || profile?.onboarding_completed_at
    || profile?.college_declared_at
    || null

  const termsElapsed = anchorTimestamp
    ? Math.max(0, termInfo.termIndex - academicTermIndex(anchorTimestamp))
    : 0

  const rawSemester = anchorSem + termsElapsed
  const isCompleted = rawSemester > totalSemesters
  const effectiveSemester = Math.min(totalSemesters, rawSemester)
  const effectiveYear = anchorYear === 6
    ? 6
    : Math.min(Math.ceil(totalSemesters / 2), Math.ceil(effectiveSemester / 2))

  return {
    hasSchedule: true,
    initialYear: anchorYear,
    initialSemester: anchorSem,
    effectiveYear,
    effectiveSemester,
    totalSemesters,
    termsElapsed,
    isCompleted,
    termLabel: termInfo.termLabel,
    nextTransitionLabel: termInfo.nextTransitionLabel,
  }
}
