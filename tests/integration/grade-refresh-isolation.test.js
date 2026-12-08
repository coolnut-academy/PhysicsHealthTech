/**
 * Regression Tests: M.5 Grade Isolation Across Page Refresh (F5) & Misplaced Submission Repair
 *
 * Covers the real production incident (students 17522 & 17482):
 * 1. Frontend checkAuth() / showLoggedInView() / loadStudentDashboard() preserving M5 across F5 reload
 * 2. Frontend self-healing when sessionStorage profile was previously poisoned with M4
 * 3. Backend StudentService.getDashboard() auto-healing mismatched grade & missing grade payload
 * 4. Backend repairMisplacedCrossGradeSubmissions() moving M4/PHT4-W03 -> M5/PHT5-W03 cleanly & idempotently
 * 5. TeacherService.getGradebookMatrix() enriching out_of_roster_items with student_name & code_5_digit
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { api, repairMisplacedCrossGradeSubmissions, migrateRoomsTo3AndRepair2569 } = require("../../backend/Entry.gs");
const SheetRepository = require("../../backend/SheetRepository.gs");
const AuthService = require("../../backend/AuthService.gs");
const {
  SYNTHETIC_YEARS,
  SYNTHETIC_TEACHERS,
  SYNTHETIC_M4_SYLLABUS
} = require("../fixtures/synthetic-data");

function buildM5Syllabus(yearId = "yr_2569") {
  const tasks = [];
  const links = [];
  const worksheets = [];
  for (let i = 1; i <= 9; i++) {
    const wsCode = `PHT5-W0${i}`;
    const taskCode = `T5-0${i}`;
    worksheets.push({ code: wsCode, worksheet_code: wsCode, title: `ใบงานที่ ${i} ม.5`, order_no: i, due_at: "2026-12-31T23:59:59Z" });
    tasks.push({ task_code: taskCode, title: `ภารกิจ ม.5-${i}`, max_points_int: i === 9 ? 2000 : 1000, required: true });
    links.push({ worksheet_code: wsCode, task_code: taskCode });
  }
  return {
    syllabus_version_id: `syl_m5_${yearId.replace("yr_", "")}_v1`,
    academic_year_id: yearId,
    grade: "M5",
    version_no: 1,
    course_max_points_int: 10000,
    sessions_count: 20,
    minutes_per_session: 100,
    state: "published",
    worksheets,
    tasks,
    links
  };
}

function buildM4Syllabus(yearId = "yr_2569") {
  return {
    ...JSON.parse(JSON.stringify(SYNTHETIC_M4_SYLLABUS)),
    syllabus_version_id: `syl_m4_${yearId.replace("yr_", "")}_v1`,
    academic_year_id: yearId
  };
}

function simulateFrontendRefresh(storedProfile) {
  const appJsCode = fs.readFileSync(path.join(__dirname, "..", "..", "js", "app.js"), "utf8");
  const localData = {};
  const sessionData = {
    PHT_SESSION_TOKEN: "tok_m5_refresh",
    PHT_USER_PROFILE: JSON.stringify(storedProfile),
    PHT_CACHE_DASHBOARD_yr_2569_M4: JSON.stringify({ stale: true })
  };
  const apiCalls = [];
  const domElements = {};

  function getEl(id) {
    if (!domElements[id]) {
      domElements[id] = {
        id,
        style: {},
        innerHTML: "",
        textContent: "",
        value: "",
        dataset: {},
        classList: { add() {}, remove() {} },
        getContext: () => ({
          clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {}
        }),
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        appendChild() {},
        remove() {}
      };
    }
    return domElements[id];
  }

  let onDomLoaded = null;
  const sandbox = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => {},
    localStorage: {
      getItem: k => (k in localData ? localData[k] : null),
      setItem: (k, v) => { localData[k] = String(v); },
      removeItem: k => { delete localData[k]; },
      get length() { return Object.keys(localData).length; },
      key: i => Object.keys(localData)[i] || null
    },
    sessionStorage: {
      getItem: k => (k in sessionData ? sessionData[k] : null),
      setItem: (k, v) => { sessionData[k] = String(v); },
      removeItem: k => { delete sessionData[k]; },
      get length() { return Object.keys(sessionData).length; },
      key: i => Object.keys(sessionData)[i] || null
    },
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => getEl("dyn_" + Math.random()),
      addEventListener: (ev, cb) => { if (ev === "DOMContentLoaded") onDomLoaded = cb; }
    },
    window: {}
  };

  sandbox.window = sandbox;
  sandbox.window.innerWidth = 1024;
  sandbox.window.innerHeight = 768;
  sandbox.window.addEventListener = () => {};
  sandbox.window.lucide = { createIcons: () => {} };
  sandbox.window.apiClient = {
    sessionToken: "tok_m5_refresh",
    userProfile: JSON.parse(JSON.stringify(storedProfile)),
    isLoggedIn() { return Boolean(this.sessionToken); },
    getRole() { return this.userProfile ? this.userProfile.role : null; },
    getProfile() { return this.userProfile; },
    setSession(t, p) {
      this.sessionToken = t;
      this.userProfile = p;
      sessionData.PHT_SESSION_TOKEN = t;
      sessionData.PHT_USER_PROFILE = JSON.stringify(p);
    },
    clearSession() {
      this.sessionToken = "";
      this.userProfile = null;
      delete sessionData.PHT_SESSION_TOKEN;
      delete sessionData.PHT_USER_PROFILE;
    },
    call: async (action, payload) => {
      apiCalls.push({ action, payload });
      if (action === "student.dashboard") {
        return {
          ok: true,
          data: {
            profile: {
              ...storedProfile,
              grade: payload.grade,
              year_be: 2569,
              is_out_of_roster: payload.grade !== "M5"
            },
            score_summary: { graded_earned_points: 0, reviewed_max_points: 0, accumulated_points_capped_100: 0, pending_task_count: 9, approved_bonus_points: 0 },
            worksheet_summary: { submitted_distinct: 1, graded_distinct: 0, progress_percent: 11 },
            worksheet_cards: []
          }
        };
      }
      return { ok: true, data: {} };
    }
  };

  vm.runInNewContext(appJsCode, sandbox);
  if (onDomLoaded) onDomLoaded();

  return { app: sandbox.window.app, apiCalls, sessionData };
}

function runGradeRefreshIsolationTests() {
  console.log("▶ Running Grade Refresh Isolation & Misplaced Submission Repair Tests...");

  // Test 1: Frontend F5 reload preserves M5 for student 17522
  {
    console.log("  - Test 1: Frontend F5 reload keeps M5 student 17522 strictly in M5 (never M4)");
    const m5Profile = {
      student_uid: "std_17522",
      code_5_digit: "17522",
      display_name: "นางสาวณัฐวดี วรรณโชติโยธิน",
      role: "student",
      grade: "M5",
      room: 1,
      roll_no: 20,
      academic_year_id: "yr_2569",
      available_enrollments: [
        { enrollment_id: "enr_m5_020", academic_year_id: "yr_2569", year_be: 2569, grade: "M5", room: 1, roll_no: 20 }
      ]
    };

    const { app, apiCalls } = simulateFrontendRefresh(m5Profile);
    assert.strictEqual(app.currentGrade, "M5", "M5 student currentGrade must remain M5 after refresh");
    assert.strictEqual(app.currentYearId, "yr_2569");
    const dashCall = apiCalls.find(c => c.action === "student.dashboard");
    assert(dashCall, "student.dashboard must be invoked on refresh");
    assert.strictEqual(dashCall.payload.grade, "M5", "student.dashboard must request grade M5, never M4");
  }

  // Test 2: Frontend self-heals even when sessionStorage profile was previously corrupted to M4
  {
    console.log("  - Test 2: Frontend self-heals previously poisoned M4 sessionStorage back to M5 via available_enrollments");
    const poisonedProfile = {
      student_uid: "std_17522",
      code_5_digit: "17522",
      display_name: "นางสาวณัฐวดี วรรณโชติโยธิน",
      role: "student",
      grade: "M4",
      is_out_of_roster: true,
      room: null,
      roll_no: null,
      academic_year_id: "yr_2569",
      available_enrollments: [
        { enrollment_id: "enr_m5_020", academic_year_id: "yr_2569", year_be: 2569, grade: "M5", room: 1, roll_no: 20 }
      ]
    };

    const { app, apiCalls } = simulateFrontendRefresh(poisonedProfile);
    assert.strictEqual(app.currentGrade, "M5", "Poisoned M4 sessionStorage must self-heal to M5");
    const dashCall = apiCalls.find(c => c.action === "student.dashboard");
    assert.strictEqual(dashCall.payload.grade, "M5", "Dashboard request must self-heal to M5");
  }

  // Test 3: Backend StudentService auto-resolves mismatched grade & omitted grade
  const repo = new SheetRepository();
  repo.initMemoryTable("AcademicYears", [
    { academic_year_id: "yr_2569", year_be: 2569, state: "open", created_at: "2026-05-01T00:00:00Z" }
  ]);
  repo.initMemoryTable("Teachers", SYNTHETIC_TEACHERS);
  repo.initMemoryTable("Students", [
    { student_uid: "std_17522", code_5_digit: "17522", display_name: "นางสาวณัฐวดี วรรณโชติโยธิน", status: "active" },
    { student_uid: "std_17763", code_5_digit: "17763", display_name: "นายพิพัฒน์ จุลบุตร", status: "active" }
  ]);
  repo.initMemoryTable("Enrollments", [
    { enrollment_id: "enr_m4_001", academic_year_id: "yr_2569", student_uid: "std_17763", grade: "M4", room: "1", roll_no: 1, status: "active" },
    { enrollment_id: "enr_m5_020", academic_year_id: "yr_2569", student_uid: "std_17522", grade: "M5", room: "1", roll_no: 20, status: "active" }
  ]);
  repo.initMemoryTable("SyllabusVersions", [buildM4Syllabus("yr_2569"), buildM5Syllabus("yr_2569")]);
  repo.initMemoryTable("Sessions", []);
  repo.initMemoryTable("LoginAttempts", []);
  repo.initMemoryTable("Submissions", []);
  repo.initMemoryTable("SubmissionVersions", []);
  repo.initMemoryTable("SubmissionFiles", []);
  repo.initMemoryTable("EvidenceReviews", []);
  repo.initMemoryTable("GradeEntries", []);
  repo.initMemoryTable("GradeDrafts", []);
  repo.initMemoryTable("GradeRevisions", []);
  repo.initMemoryTable("BonusAwards", []);
  repo.initMemoryTable("Operations", []);
  repo.initMemoryTable("AuditLogs", []);

  const login17522 = AuthService.studentLogin("17522", "", repo);
  assert.strictEqual(login17522.ok, true);
  const tok17522 = login17522.data.session_token;

  const loginTch = AuthService.teacherLogin({ auth_secret: "coolnut1618" }, repo);
  assert.strictEqual(loginTch.ok, true);
  const tokTch = loginTch.data.session_token;

  // Student submits PHT5-W01 normally
  const subW01 = api({
    action: "submissions.submitBatch",
    session_token: tok17522,
    payload: {
      worksheet_code: "PHT5-W01",
      academic_year_id: "yr_2569",
      grade: "M5",
      note: "ใบงาน 1",
      files: [{ file_name: "w1.jpg", mime_type: "image/jpeg", file_base64: "b64w1" }]
    }
  }, repo);
  assert.strictEqual(subW01.ok, true);

  {
    console.log("  - Test 3: Backend student.dashboard auto-corrects stale grade M4 -> M5 and handles omitted payload");
    const staleM4Req = api({
      action: "student.dashboard",
      session_token: tok17522,
      payload: { academic_year_id: "yr_2569", grade: "M4" }
    }, repo);
    assert.strictEqual(staleM4Req.ok, true);
    assert.strictEqual(staleM4Req.data.profile.grade, "M5", "Backend must auto-heal M4 request back to enrolled M5");
    assert.strictEqual(staleM4Req.data.profile.is_out_of_roster, false);
    const w01Card = staleM4Req.data.worksheet_cards.find(c => c.worksheet_code === "PHT5-W01");
    assert(w01Card && w01Card.main_status === "submitted", "M5 W01 submission must remain visible");

    const omittedReq = api({
      action: "student.dashboard",
      session_token: tok17522,
      payload: {}
    }, repo);
    assert.strictEqual(omittedReq.ok, true, "Omitting academic_year_id/grade must not throw");
    assert.strictEqual(omittedReq.data.profile.grade, "M5");
  }

  // Test 4 & 5: Simulate misplaced M4/PHT4-W03 submission -> check teacher out_of_roster enrichment -> run repair helper
  {
    console.log("  - Test 4 & 5: Teacher out_of_roster enrichment + repairMisplacedCrossGradeSubmissions idempotency");
    const misplacedW03 = api({
      action: "submissions.submitBatch",
      session_token: tok17522,
      payload: {
        worksheet_code: "PHT4-W03",
        academic_year_id: "yr_2569",
        grade: "M4",
        note: "ส่งใบงาน 3 ตอนติดบั๊ก M4",
        files: [
          { file_name: "w3_p1.jpg", mime_type: "image/jpeg", file_base64: "b64w3p1" },
          { file_name: "w3_p2.jpg", mime_type: "image/jpeg", file_base64: "b64w3p2" }
        ]
      }
    }, repo);
    assert.strictEqual(misplacedW03.ok, true);
    assert.strictEqual(misplacedW03.data.out_of_roster, true);

    // Check Teacher M4 matrix enriches student_name & code_5_digit on out_of_roster_items
    const m4Before = api({
      action: "teacher.gradebookMatrix",
      session_token: tokTch,
      payload: { academic_year_id: "yr_2569", grade: "M4", room: "all" }
    }, repo);
    assert.strictEqual(m4Before.data.out_of_roster_count, 1);
    assert.strictEqual(m4Before.data.out_of_roster_items[0].code_5_digit, "17522");
    assert.strictEqual(m4Before.data.out_of_roster_items[0].student_name, "นางสาวณัฐวดี วรรณโชติโยธิน");
    assert(m4Before.data.out_of_roster_items[0].submitted_at, "submitted_at must be populated");

    // Run one-click repair
    const repair1 = repairMisplacedCrossGradeSubmissions(repo);
    assert.strictEqual(repair1.ok, true);
    assert.strictEqual(repair1.repaired_count, 1);
    assert.strictEqual(repair1.repaired_items[0].from, "M4/PHT4-W03");
    assert.strictEqual(repair1.repaired_items[0].to, "M5/PHT5-W03");

    // Verify M4 out_of_roster is now 0
    const m4After = api({
      action: "teacher.gradebookMatrix",
      session_token: tokTch,
      payload: { academic_year_id: "yr_2569", grade: "M4", room: "all" }
    }, repo);
    assert.strictEqual(m4After.data.out_of_roster_count, 0);

    // Verify M5 now has both W01 and W03 with files intact
    const m5After = api({
      action: "teacher.gradebookMatrix",
      session_token: tokTch,
      payload: { academic_year_id: "yr_2569", grade: "M5", room: "all" }
    }, repo);
    const row17522 = m5After.data.rows.find(r => r.student_uid === "std_17522");
    assert.strictEqual(row17522.submitted_count, 2, "Student 17522 must now show 2 submitted worksheets in M5 (W01 + W03)");

    const histW03 = api({
      action: "submissions.history",
      session_token: tokTch,
      payload: { student_uid: "std_17522", worksheet_code: "PHT5-W03", academic_year_id: "yr_2569", grade: "M5" }
    }, repo);
    assert.strictEqual(histW03.ok, true);
    assert.strictEqual(histW03.data.versions.length, 1);
    assert.strictEqual(histW03.data.versions[0].files.length, 2, "Both uploaded photos must remain intact after repair");

    // Verify idempotency
    const repair2 = repairMisplacedCrossGradeSubmissions(repo);
    assert.strictEqual(repair2.repaired_count, 0, "Second repair run must be idempotent (0 changes)");
  }

  // Test 6: One-click room migration (4/1 => 4/3, 5/1 => 5/3) + combined repair + UI/CSV consistency
  {
    console.log("  - Test 6: migrateRoomsTo3AndRepair2569 converts 4/1=>4/3, 5/1=>5/3 idempotently & index.html/CSV match");
    const migRes1 = migrateRoomsTo3AndRepair2569(repo);
    assert.strictEqual(migRes1.ok, true);
    assert.strictEqual(migRes1.rooms_updated_count, 2, "Both M4 and M5 yr_2569 enrollments must migrate from room 1 to 3");

    const m4Room3 = api({
      action: "teacher.gradebookMatrix",
      session_token: tokTch,
      payload: { academic_year_id: "yr_2569", grade: "M4", room: "3" }
    }, repo);
    assert.strictEqual(m4Room3.ok, true);
    assert.strictEqual(m4Room3.data.rows.length, 1);
    assert.strictEqual(String(m4Room3.data.rows[0].room), "3");

    const m5Room3 = api({
      action: "teacher.gradebookMatrix",
      session_token: tokTch,
      payload: { academic_year_id: "yr_2569", grade: "M5", room: "3" }
    }, repo);
    assert.strictEqual(m5Room3.ok, true);
    assert.strictEqual(m5Room3.data.rows.length, 1);
    assert.strictEqual(String(m5Room3.data.rows[0].room), "3");

    const migRes2 = migrateRoomsTo3AndRepair2569(repo);
    assert.strictEqual(migRes2.rooms_updated_count, 0, "Second migration run must be idempotent");

    const html = fs.readFileSync(path.join(__dirname, "..", "..", "index.html"), "utf8");
    assert(html.includes('value="3" selected>ห้อง 3'), "index.html room selector must default to Room 3");
    assert(!html.includes('<option value="2">ห้อง 2</option>'), "Non-existent Room 2 option must be removed");
    const csv = fs.readFileSync(path.join(__dirname, "..", "..", "Enrollments_2569.csv"), "utf8");
    assert(!/,(M4|M5),1,/.test(csv), "Enrollments_2569.csv must have no remaining room 1 entries");
  }

  console.log("✔ All Grade Refresh Isolation & Misplaced Submission Repair Tests Passed!\n");
}

if (require.main === module) {
  runGradeRefreshIsolationTests();
}

module.exports = runGradeRefreshIsolationTests;
