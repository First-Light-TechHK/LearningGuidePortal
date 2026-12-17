'use strict'

// Shared by the standalone production Next check and Admin's paired browser run.
// The caller supplies a transaction guarded by the identity of a disposable cluster.
const assert = require('node:assert/strict')
const isoDay = day => new Date(day * 86_400_000).toISOString().slice(0, 10)
const uid = number => '00000000-0000-4000-8000-' + String(number).padStart(12, '0')
const quote = value => "'" + String(value).replaceAll("'", "''") + "'"

module.exports = async function reportingContract({ portal, token, today, sql, observe, stage }) {
  const hkDay = Date.parse(today) / 86_400_000
  const date = (day, offset = 0) => new Date((hkDay + day) * 86_400_000 - 8 * 3_600_000 + offset).toISOString()
  const student = (id, createdAt, fields) => ({ id, createdAt, role: 'student', status: 'active', ...fields })
  const historic = [student('old', date(-31)), student('last-day', date(-1)), student('early', date(-1, 86_399_999))]
  const current = [
    student('today', date(0)),
    student('today-merged', date(0), { mergedIntoUserId: 'today' }),
    student('today-staff', date(0), { role: 'operator' }),
    student('future', date(1)),
  ]
  const snapshot = (users, renamed = false) => JSON.stringify({
    version: 1, users, sessions: [],
    courses: [{ id: renamed ? 'portal-course-new' : 'portal-course-old', adminCourseId: 'admin-course-a',
      status: 'published', sections: [], title: renamed ? 'Current course title' : 'Previous course title' }],
  })
  function saveSnapshot(content) {
    sql(`UPDATE app_files SET content = ${quote(content)}, byte_size = ${Buffer.byteLength(content)} WHERE path = 'learning_guide/product.json'`)
  }
  function events() {
    const fixtures = [
      [1, 1, 'visit', null, -1], [2, 1, 'visit', null, -1], [3, 1, 'visit', null, -2],
      [4, 2, 'visit', null, -2], [5, 3, 'visit', null, -7], [6, 4, 'visit', null, -8],
      [7, 5, 'visit', null, 0],
      [9, 1, 'lesson', 'admin-course-a', -1], [10, 2, 'course', 'archived-course', -1],
      [11, 2, 'lesson', 'admin-course-a', -2], [12, 4, 'course', 'archived-course', -8],
      [13, 5, 'course', 'today-only', 0],
    ]
    const values = fixtures.map(([event, visitor, eventType, course, day]) =>
      `(${[quote(uid(event)),quote(uid(visitor)),quote(eventType), course === null ? 'NULL' : quote(course),eventType === 'lesson' ? quote('lesson-' + event) : 'NULL',quote(date(day))].join(',')})`)
    sql('INSERT INTO reporting_page_events(event_id,visitor_id,event_type,course_id,lesson_id,occurred_at) VALUES ' + values.join(','))
  }
  stage('seed')
  saveSnapshot(snapshot([...historic, ...current]))
  events()
  stage('ingestion')
  const event = { id: uid(500), visitorId: uid(500), type: 'visit' }
  const headers = { Origin: portal, 'User-Agent': 'Mozilla/5.0 (local QA)', 'Content-Type': 'application/json' }
  const optedIn = { ...headers, Cookie: 'lg_analytics_consent=optional' }
  async function post(headers, data) {
    const response = await fetch(portal + '/api/reporting/events', {
      method: 'POST', headers, body: JSON.stringify(data), redirect: 'error',
    })
    return response.status
  }
  assert.equal(await post(headers, event), 403)
  assert.equal(sql('SELECT count(*) FROM reporting_page_events WHERE event_id=' + quote(event.id)).trim(), '0')
  const approval = await fetch(portal + '/api/reporting/events', {
    headers: { ...optedIn, 'x-reporting-event': event.id }, redirect: 'error',
  })
  assert.equal(approval.status, 200)
  assert.equal((await approval.json()).enabled, true)
  const context = approval.headers.get('x-reporting-context')
  assert.ok(context)
  const retry = { ...optedIn, 'x-reporting-context': context }
  assert.equal(await post(retry, { ...event, id: uid(503) }), 409)
  assert.equal(sql('SELECT count(*) FROM reporting_page_events WHERE event_id=' + quote(uid(503))).trim(), '0')
  assert.equal(await post(retry, event), 204)
  assert.equal(await post(retry, event), 204)
  assert.equal(await post(optedIn, event), 204)
  assert.equal(await post({ ...optedIn, 'User-Agent': 'QABot' }, { ...event, id: uid(501) }), 204)
  const rows = sql(`SELECT event_id,visitor_id,event_type FROM reporting_page_events
    WHERE event_id IN ('${uid(500)}','${uid(501)}')`)
  assert.equal(rows.trim(), `${uid(500)}|${uid(500)}|visit`)

  // Count an actual collected view in the completed-day reports. Only move its
  // timestamp after checking canonical ownership, deduplication and rejection.
  const courseEvent = { id: uid(8), visitorId: uid(1), type: 'course', courseId: 'portal-course-old' }
  assert.equal(await post(optedIn, { ...courseEvent, id: uid(502), courseId: 'not-present' }), 400)
  assert.equal(await post(optedIn, courseEvent), 204)
  assert.equal(await post(optedIn, courseEvent), 204)
  const saved = sql(`SELECT course_id,event_type FROM reporting_page_events
    WHERE event_id IN ('${uid(8)}','${uid(502)}')`)
  assert.equal(saved.trim(), 'admin-course-a|course')
  sql(`UPDATE reporting_page_events SET occurred_at=${quote(date(-1))} WHERE event_id='${uid(8)}'`)
  saveSnapshot(snapshot([...historic, ...current], true))

  const path = (tab, period) => `/api/integration/reporting/${tab}?period=${period}&coverage=observed`
  assert.equal((await fetch(portal + path('students', 1), { redirect: 'error' })).status, 401)
  async function report(tab, period, expected = 200) {
    const response = await fetch(portal + path(tab, period), {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
    })
    assert.equal(response.status, expected)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const body = await response.json()
    if (observe) await observe.report(tab, period, expected, body)
    return body
  }

  // A correctly shaped order, even with provider-looking fields, is not a checked payment.
  stage('order-provenance')
  const raw = { id: 'manual', userId: 'qa', paymentMode: 'stripe', kind: 'purchase', status: 'paid',
    amountMinor: 3900, currency: 'usd', paidAt: date(0), livemode: true, stripePaymentIntentId: 'pi_local',
    receipt: { live: false, key: 'untrusted' },
    paymentEvidence: { version: 1, paymentIntentId: 'pi_local', live: false, mac: '0'.repeat(64) } }
  saveSnapshot(JSON.stringify({ ...JSON.parse(snapshot([...historic, ...current], true)),
    orders: [raw, { ...raw, id: 'old', paidAt: null }, { ...raw, id: 'demo', paymentMode: 'demo' }] }))
  const orders = await fetch(portal + '/api/integration/reporting/orders?period=1&evidence=verified&window=through-today', {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
  })
  assert.equal(orders.status, 200)
  const orderReport = await orders.json()
  assert.equal(orderReport.endDate, today)
  assert.equal(orderReport.evidence.mode, 'test')
  assert.equal(orderReport.evidence.unverifiedOrders, 1)
  assert.equal(orderReport.evidence.demoOrders, 1)
  assert.equal(orderReport.undatedOrders, 1)
  assert.equal(orderReport.recordedAmountMinor, 0)
  assert.equal(orderReport.recordedOrders, 0)
  if (observe) await observe.report('orders', 1, 200, orderReport)
  assert.doesNotMatch(JSON.stringify(orderReport), /pi_local|paymentEvidence|userId|untrusted/)
  saveSnapshot(snapshot([...historic, ...current], true))

  stage('positive-report')
  if (observe) await observe.ui('1', 'through-today')
  // Exercise the live contract separately so old clients remain covered.
  for (const [period, expectedViews, expectedRegistrations] of [[1, 1, 1], [7, 5, 3], [30, 6, 3]]) {
    for (const tab of ['students', 'course-views']) {
      const url = portal + path(tab, period) + '&window=through-today'
      const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' })
      assert.equal(response.status, 200)
      const data = await response.json()
      assert.equal(data.window, 'through-today')
      assert.equal(data.endDate, today)
      assert.equal(data.daily.at(-1).date, today)
      assert.equal(data.coverageStatus, 'unverified')
      if (tab === 'students') {
        assert.equal(data.newRegistrations, expectedRegistrations)
        assert.equal(data.totalRegisteredStudents, 4)
        assert.equal(data.daily.at(-1).registrations, 1)
        assert.equal(data.daily.length, period)
      } else {
        assert.equal(data.totalViews, expectedViews)
        assert.equal(data.daily.at(-1).views, 1)
        assert.equal(data.daily.length, Math.min(period, 11))
        assert.equal(data.startDate, isoDay(hkDay - Math.min(period - 1, 10)))
      }
    }
  }
  const windows = []
  for (const [period, visitors, courseViews] of [[1,1,3],[7,3,4],[30,4,5]]) {
    const students = await report('students', period)
    const dates = Array.from({ length: period }, (_, i) => isoDay(hkDay - period + i))
    assert.equal(students.startDate, dates[0])
    assert.equal(students.endDate, dates.at(-1))
    assert.equal(students.todayDate, today)
    assert.equal(students.todayRegistrations, 1)
    assert.equal(students.newRegistrations, 2)
    assert.equal(students.totalRegisteredStudents, 3)
    assert.equal(students.uniqueVisitors, visitors)
    assert.equal(students.coverageStatus, period === 30 ? 'partial' : 'complete')
    assert.deepEqual(students.daily.map(row => row.date), dates)
    assert.equal(students.daily.at(-1).registrations, 2)
    assert.equal(students.daily.at(-1).visitors, 1)
    const course = await report('course-views', period)
    assert.equal(course.totalViews, courseViews)
    assert.deepEqual(course.daily.map(row => row.date), dates)
    assert.equal(course.daily.at(-1).views, 3)
    assert.equal(course.courses.find(row => row.courseId === 'admin-course-a').courseName, 'Current course title')
    assert.equal(course.courses.some(row => row.courseId === 'today-only'), false)
    assert.equal(course.courses.some(row => row.courseId === 'archived-course'), true)
    windows.push({ period, startDate: students.startDate, endDate: students.endDate,
      visitors, courseViews, todayDate: today, todayRegistrations: students.todayRegistrations,
      newRegistrations: students.newRegistrations, historicalTotal: students.totalRegisteredStudents,
      coverage: students.coverageStatus })
    if (period === 30) {
      assert.equal(students.daily[0].visitors, null)
      assert.equal(course.daily[0].views, null)
    }
  }
  stage('verified-zero')
  saveSnapshot(snapshot(historic))
  sql('TRUNCATE reporting_page_events')
  if (observe) await observe.ui('0', 'through-today')
  const verified = await report('students', 1)
  assert.equal(verified.uniqueVisitors, 0)
  assert.equal(verified.todayRegistrations, 0)
  const zero = await report('course-views', 1)
  assert.equal(zero.totalViews, 0)
  assert.equal(zero.uniqueViewers, 0)
  assert.deepEqual(zero.courses, [])
  assert.equal((await report('course-views', 30)).daily[0].views, null)
  stage('source-failure')
  saveSnapshot('{...')
  if (observe) await observe.ui('Data unavailable', 'through-today')
  const mixed = await report('students', 1)
  assert.equal(mixed.todayRegistrations, null)
  assert.equal(mixed.registrationReason, 'REGISTRATION_SOURCE_FAILED')
  assert.equal(mixed.newRegistrations, null)
  assert.equal(mixed.uniqueVisitors, 0)
  sql('DROP TABLE reporting_page_events')
  assert.equal((await report('students', 1, 503)).code, 'reporting_sources_failed')
  assert.equal((await report('course-views', 1, 503)).code, 'analytics_query_failed')
  return { windows, verifiedZero: [verified.uniqueVisitors, zero.totalViews, zero.uniqueViewers],
    unknown: mixed.todayRegistrations, fullSourceFailure: 503 }
}
