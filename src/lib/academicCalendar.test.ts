import test from 'node:test'
import assert from 'node:assert/strict'
import {
  academicTermIndex,
  getAcademicLockState,
  getIndianTermInfo,
  inferTotalSemesters,
  resolveAcademicProgress,
} from './academicCalendar'

test('academicTermIndex follows IST Odd (Jul-Dec) and Even (Jan-Jun) boundaries cleanly', () => {
  // Dec 31 2026 23:00 IST (17:30 UTC) -> Odd term 2026
  const decEnd = '2026-12-31T17:30:00Z'
  // Jan 01 2027 00:30 IST (Dec 31 19:00 UTC) -> Even term 2027
  const janStart = '2026-12-31T19:00:00Z'
  // Jun 30 2027 23:00 IST -> Still Even term 2027
  const junEnd = '2027-06-30T17:30:00Z'
  // Jul 01 2027 00:30 IST -> Odd term 2027
  const julStart = '2027-06-30T19:00:00Z'

  assert.equal(getIndianTermInfo(decEnd).termKind, 'odd')
  assert.equal(getIndianTermInfo(janStart).termKind, 'even')
  assert.equal(academicTermIndex(janStart) - academicTermIndex(decEnd), 1)
  assert.equal(academicTermIndex(junEnd) - academicTermIndex(janStart), 0)
  assert.equal(academicTermIndex(julStart) - academicTermIndex(junEnd), 1)
})

test('inferTotalSemesters supports Indian 3-yr, 4-yr, 5-yr, and PG degree durations', () => {
  assert.equal(inferTotalSemesters({ course: 'B.Tech', initialYear: 2, initialSemester: 3 }), 8)
  assert.equal(inferTotalSemesters({ course: 'BCA', initialYear: 1, initialSemester: 1 }), 6)
  assert.equal(inferTotalSemesters({ course: 'Diploma in CS', initialYear: 2, initialSemester: 3 }), 6)
  assert.equal(inferTotalSemesters({ course: 'B.Arch', initialYear: 3, initialSemester: 5 }), 10)
  assert.equal(inferTotalSemesters({ course: 'MCA', initialYear: 6, initialSemester: 1 }), 4)
  assert.equal(inferTotalSemesters({ course: 'MBA', programLevel: 'postgraduate', initialSemester: 2 }), 4)
})

test('resolveAcademicProgress advances semester & year cleanly and detects course completion for pass-outs', () => {
  const profile = {
    college_id: 'col-1',
    course: 'B.Tech',
    year_of_study: 2,
    semester: 3,
    academic_declared_at: '2026-12-13T10:00:00Z', // Dec 2026 -> Odd term
  }

  // Same term (Dec 2026): stays Year 2, Sem 3
  const sameTerm = resolveAcademicProgress(profile, '2026-12-20T10:00:00Z')
  assert.equal(sameTerm.effectiveSemester, 3)
  assert.equal(sameTerm.effectiveYear, 2)
  assert.equal(sameTerm.isCompleted, false)

  // Next Even term (Feb 2027): Sem 4, Year 2
  const even2027 = resolveAcademicProgress(profile, '2027-02-10T10:00:00Z')
  assert.equal(even2027.effectiveSemester, 4)
  assert.equal(even2027.effectiveYear, 2)
  assert.equal(even2027.isCompleted, false)

  // Next Odd term (Aug 2027): Sem 5, Year 3
  const odd2027 = resolveAcademicProgress(profile, '2027-08-15T10:00:00Z')
  assert.equal(odd2027.effectiveSemester, 5)
  assert.equal(odd2027.effectiveYear, 3)
  assert.equal(odd2027.isCompleted, false)

  // Final Sem 8 (Mar 2029): Sem 8, Year 4, not yet graduated
  const finalSem = resolveAcademicProgress(profile, '2029-03-10T10:00:00Z')
  assert.equal(finalSem.effectiveSemester, 8)
  assert.equal(finalSem.effectiveYear, 4)
  assert.equal(finalSem.isCompleted, false)

  // Passed out (Aug 2029): marks course completed & alumni-eligible
  const passedOut = resolveAcademicProgress(profile, '2029-08-01T10:00:00Z')
  assert.equal(passedOut.isCompleted, true)
  assert.equal(passedOut.effectiveSemester, 8)
  assert.equal(passedOut.effectiveYear, 4)
})

test('getAcademicLockState locks already-set fields individually and locks all once complete', () => {
  const partial = getAcademicLockState(
    { college_id: 'c1', course: 'B.Tech', department: null, year_of_study: null, semester: null },
    true,
  )
  assert.equal(partial.collegeLocked, true)
  assert.equal(partial.courseLocked, true)
  assert.equal(partial.departmentLocked, false)
  assert.equal(partial.yearLocked, false)
  assert.equal(partial.semesterLocked, false)
  assert.equal(partial.allLocked, false)

  const complete = getAcademicLockState(
    { college_id: 'c1', course: 'B.Tech', department: 'CSE', year_of_study: 2, semester: 3 },
    true,
  )
  assert.equal(complete.allLocked, true)
  assert.equal(complete.hasAnyEditableAcademic, false)
})
