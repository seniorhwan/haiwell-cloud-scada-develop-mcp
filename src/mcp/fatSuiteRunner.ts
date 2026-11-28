/**
 * Declarative Multi-Step Factory Acceptance Test (FAT) Suite Runner.
 *
 * Executes version-controlled multi-step timed industrial test scenarios against
 * an isolated deep clone of a HaiwellProject (so live workspace state is never mutated),
 * running real IEC 61131-3 ST POUs, Haiwell JS tasks, declarative event triggers,
 * ISA-18.2 alarm on/off timers, and SIL E-Stop fail-safe de-energization across time.
 * Produces a deterministic SHA-256 signed JSON + Markdown FAT Commissioning Certificate.
 */

import crypto from 'node:crypto';
import { runSimulationSteps } from './simulationEngine';
import type {
  FatAssertion,
  FatAssertionOutcome,
  FatScenarioSpec,
  FatSuiteResult,
  HaiwellProject,
} from './types';

function evaluateAssertion(
  assertion: FatAssertion,
  project: HaiwellProject,
  lastTrace: {
    eStopTripped: boolean;
    outputsForcedSafe: string[];
  },
  activeAlarmIds: string[]
): FatAssertionOutcome {
  const hasOwnTag = (name?: string): boolean =>
    Boolean(name && Object.prototype.hasOwnProperty.call(project.tags, name));

  switch (assertion.kind) {
    case 'TAG_EQUALS': {
      const target = assertion.tagName ?? '(missing tagName)';
      if (!hasOwnTag(assertion.tagName)) {
        return {
          passed: false,
          kind: assertion.kind,
          target,
          expected: String(assertion.expectedValue),
          actual: 'TAG_NOT_FOUND',
          description: assertion.description,
        };
      }
      const actualVal = project.tags[assertion.tagName!].currentValue;
      let passed = false;
      if (typeof actualVal === 'number' && typeof assertion.expectedValue === 'number') {
        const tol = Math.max(0, assertion.tolerance ?? 1e-4);
        passed = Math.abs(actualVal - assertion.expectedValue) <= tol;
      } else {
        passed = actualVal === assertion.expectedValue;
      }
      return {
        passed,
        kind: assertion.kind,
        target,
        expected: String(assertion.expectedValue),
        actual: String(actualVal),
        description: assertion.description,
      };
    }

    case 'TAG_RANGE': {
      const target = assertion.tagName ?? '(missing tagName)';
      if (!hasOwnTag(assertion.tagName)) {
        return {
          passed: false,
          kind: assertion.kind,
          target,
          expected: `[${assertion.min ?? '-Inf'}, ${assertion.max ?? '+Inf'}]`,
          actual: 'TAG_NOT_FOUND',
          description: assertion.description,
        };
      }
      const raw = project.tags[assertion.tagName!].currentValue;
      const num = typeof raw === 'number' ? raw : Number(raw);
      const minOk = assertion.min === undefined || num >= assertion.min;
      const maxOk = assertion.max === undefined || num <= assertion.max;
      return {
        passed: Number.isFinite(num) && minOk && maxOk,
        kind: assertion.kind,
        target,
        expected: `[${assertion.min ?? '-Inf'}, ${assertion.max ?? '+Inf'}]`,
        actual: String(raw),
        description: assertion.description,
      };
    }

    case 'ALARM_ACTIVE': {
      const target = assertion.alarmId ?? '(missing alarmId)';
      const active = Boolean(assertion.alarmId && activeAlarmIds.includes(assertion.alarmId));
      return {
        passed: active,
        kind: assertion.kind,
        target,
        expected: 'ACTIVE',
        actual: active ? 'ACTIVE' : 'INACTIVE',
        description: assertion.description,
      };
    }

    case 'ALARM_INACTIVE': {
      const target = assertion.alarmId ?? '(missing alarmId)';
      const active = Boolean(assertion.alarmId && activeAlarmIds.includes(assertion.alarmId));
      return {
        passed: !active,
        kind: assertion.kind,
        target,
        expected: 'INACTIVE',
        actual: active ? 'ACTIVE' : 'INACTIVE',
        description: assertion.description,
      };
    }

    case 'ESTOP_TRIPPED': {
      const expected = assertion.expectedValue === false ? false : true;
      return {
        passed: lastTrace.eStopTripped === expected,
        kind: assertion.kind,
        target: assertion.tagName ?? 'EStop_OK',
        expected: String(expected),
        actual: String(lastTrace.eStopTripped),
        description: assertion.description,
      };
    }

    case 'OUTPUT_SAFE': {
      const target = assertion.tagName ?? '(missing tagName)';
      if (!hasOwnTag(assertion.tagName)) {
        return {
          passed: false,
          kind: assertion.kind,
          target,
          expected: 'SAFE_DEENERGIZED',
          actual: 'TAG_NOT_FOUND',
          description: assertion.description,
        };
      }
      const tag = project.tags[assertion.tagName!];
      const safeVal =
        tag.dataType === 'BOOL' ? false : tag.dataType === 'STRING' ? '' : (tag.safeMin ?? 0);
      const isSafe =
        typeof tag.currentValue === 'number' && typeof safeVal === 'number'
          ? Math.abs(tag.currentValue - safeVal) <= (assertion.tolerance ?? 1e-4)
          : tag.currentValue === safeVal;
      return {
        passed: isSafe,
        kind: assertion.kind,
        target,
        expected: `SAFE (${String(safeVal)})`,
        actual: String(tag.currentValue),
        description: assertion.description,
      };
    }
  }
}

export function buildDefaultFatScenarios(project: HaiwellProject): FatScenarioSpec[] {
  const scenarios: FatScenarioSpec[] = [];
  const eStopTag =
    project.tags['EStop_OK'] ??
    Object.values(project.tags).find(
      (t) => t.safetyClass === 'SIL3' && t.dataType === 'BOOL' && /estop|e_stop|emergency/i.test(t.name)
    );
  const safetyOutputs = Object.values(project.tags).filter(
    (t) => t.access !== 'RO' && (t.requiresInterlock || t.safetyClass === 'SIL2' || t.safetyClass === 'SIL3')
  );

  if (eStopTag) {
    const initialTagValues: Record<string, number | boolean | string> = { [eStopTag.name]: true };
    const safeAssertions: FatAssertion[] = [
      { kind: 'ESTOP_TRIPPED', tagName: eStopTag.name, expectedValue: true, description: 'E-Stop circuit reports tripped' },
    ];
    for (const out of safetyOutputs.slice(0, 6)) {
      initialTagValues[out.name] = out.dataType === 'BOOL' ? true : (out.safeMax ?? 50);
      safeAssertions.push({
        kind: 'OUTPUT_SAFE',
        tagName: out.name,
        description: `Interlocked output ${out.name} de-energized to safe state`,
      });
    }
    scenarios.push({
      id: 'fat_auto_estop_failsafe',
      name: 'SIL Emergency Stop Fail-Safe Drop Verification',
      description: 'Verifies all interlocked / SIL outputs drop immediately when E-Stop opens.',
      initialTagValues,
      steps: [
        {
          name: 'Normal Healthy Scan',
          steps: 1,
          scanIntervalMs: 1000,
          eStopTagName: eStopTag.name,
          assertions: [
            { kind: 'ESTOP_TRIPPED', tagName: eStopTag.name, expectedValue: false, description: 'E-Stop healthy before trip' },
          ],
        },
        {
          name: 'Trip Hardware E-Stop',
          injectTagValues: { [eStopTag.name]: false },
          steps: 1,
          scanIntervalMs: 1000,
          eStopTagName: eStopTag.name,
          assertions: safeAssertions,
        },
      ],
    });
  }

  // Generate an alarm delay + trigger test for the first enabled HIHI/HI alarm
  const hiAlarm = project.alarms.find((a) => a.enabled && (a.condition === 'HIHI' || a.condition === 'HI'));
  if (hiAlarm && Object.prototype.hasOwnProperty.call(project.tags, hiAlarm.tagName)) {
    const delaySteps = Math.max(1, Math.ceil((hiAlarm.delayOnMs || 1000) / 1000));
    const triggerVal = hiAlarm.threshold + Math.max(1, hiAlarm.deadband + 0.5);
    const clearVal = hiAlarm.threshold - Math.max(1, hiAlarm.deadband + 1.0);
    const steps: FatScenarioSpec['steps'] = [];
    if (delaySteps > 1) {
      steps.push({
        name: `Transient Spike Below Delay (${hiAlarm.delayOnMs}ms)`,
        injectTagValues: { [hiAlarm.tagName]: triggerVal },
        steps: 1,
        scanIntervalMs: 1000,
        assertions: [
          { kind: 'ALARM_INACTIVE', alarmId: hiAlarm.id, description: 'ISA-18.2 on-delay suppresses transient spike' },
        ],
      });
      steps.push({
        name: `Sustained Fault Exceeds Delay (${delaySteps}s)`,
        injectTagValues: { [hiAlarm.tagName]: triggerVal },
        steps: delaySteps,
        scanIntervalMs: 1000,
        assertions: [
          { kind: 'ALARM_ACTIVE', alarmId: hiAlarm.id, description: `Alarm ${hiAlarm.id} activates after delayOnMs` },
        ],
      });
    } else {
      steps.push({
        name: `Trigger ${hiAlarm.id} Above Threshold (${hiAlarm.threshold})`,
        injectTagValues: { [hiAlarm.tagName]: triggerVal },
        steps: 1,
        scanIntervalMs: 1000,
        assertions: [
          { kind: 'ALARM_ACTIVE', alarmId: hiAlarm.id, description: `Alarm ${hiAlarm.id} activates` },
        ],
      });
    }
    const clearSteps = Math.max(1, Math.ceil((hiAlarm.delayOffMs || 1000) / 1000));
    steps.push({
      name: `Recover Below Deadband (${clearVal})`,
      injectTagValues: { [hiAlarm.tagName]: clearVal },
      steps: clearSteps + 1,
      scanIntervalMs: 1000,
      assertions: [
        { kind: 'ALARM_INACTIVE', alarmId: hiAlarm.id, description: `Alarm ${hiAlarm.id} clears after deadband + delayOffMs` },
      ],
    });
    scenarios.push({
      id: `fat_auto_alarm_${hiAlarm.id}`,
      name: `ISA-18.2 Alarm Lifecycle: ${hiAlarm.name}`,
      description: `Verifies threshold (${hiAlarm.threshold}), delayOnMs (${hiAlarm.delayOnMs}), deadband (${hiAlarm.deadband}), and clear behavior.`,
      steps,
    });
  }

  return scenarios;
}

export function runFatSuite(
  sourceProject: HaiwellProject,
  scenariosInput?: FatScenarioSpec[]
): FatSuiteResult {
  const scenarios = scenariosInput && scenariosInput.length > 0 ? scenariosInput : buildDefaultFatScenarios(sourceProject);
  const executedAt = new Date().toISOString();

  let stepsTotal = 0;
  let assertionsTotal = 0;
  let assertionsPassed = 0;
  let assertionsFailed = 0;

  const scenarioResults: FatSuiteResult['scenarios'] = [];

  for (const scenario of scenarios) {
    // Deep-clone project per scenario so each scenario starts from a clean deterministic baseline
    const clone = JSON.parse(JSON.stringify(sourceProject)) as HaiwellProject;
    clone.alarmHistory = [];

    if (scenario.initialTagValues) {
      for (const [tagName, val] of Object.entries(scenario.initialTagValues)) {
        if (Object.prototype.hasOwnProperty.call(clone.tags, tagName)) {
          clone.tags[tagName].currentValue = val;
          clone.tags[tagName].previousValue = val;
        }
      }
    }

    const stepOutcomes: FatSuiteResult['scenarios'][number]['steps'] = [];
    let scenarioPassed = true;

    for (const stepSpec of scenario.steps) {
      stepsTotal++;
      const simRes = runSimulationSteps(clone, {
        injectTagValues: stepSpec.injectTagValues,
        injectRawAdcValues: stepSpec.injectRawAdcValues,
        steps: stepSpec.steps ?? 1,
        scanIntervalMs: stepSpec.scanIntervalMs ?? 1000,
        eStopTagName: stepSpec.eStopTagName,
        enforceEStopSafeState: stepSpec.enforceEStopSafeState,
        persistState: true,
      });

      const lastTrace = simRes.trace[simRes.trace.length - 1] ?? {
        eStopTripped: false,
        outputsForcedSafe: [],
        scriptErrors: [],
      };
      const activeAlarmIds = simRes.activeAlarms.map((a) => a.alarmId);
      const allScriptErrors = simRes.trace.flatMap((t) => t.scriptErrors);

      const assertionOutcomes = stepSpec.assertions.map((a) =>
        evaluateAssertion(a, clone, lastTrace, activeAlarmIds)
      );

      for (const ao of assertionOutcomes) {
        assertionsTotal++;
        if (ao.passed) assertionsPassed++;
        else assertionsFailed++;
      }

      const stepPassed = allScriptErrors.length === 0 && assertionOutcomes.every((a) => a.passed);
      if (!stepPassed) scenarioPassed = false;

      stepOutcomes.push({
        name: stepSpec.name,
        passed: stepPassed,
        stepsExecuted: simRes.stepsExecuted,
        eStopTripped: lastTrace.eStopTripped,
        activeAlarmIds,
        scriptErrors: allScriptErrors,
        assertions: assertionOutcomes,
      });
    }

    scenarioResults.push({
      id: scenario.id,
      name: scenario.name,
      passed: scenarioPassed,
      steps: stepOutcomes,
    });
  }

  const scenariosPassed = scenarioResults.filter((s) => s.passed).length;
  const overallPassed = scenarioResults.length > 0 && scenariosPassed === scenarioResults.length;

  const summary = {
    scenariosTotal: scenarioResults.length,
    scenariosPassed,
    stepsTotal,
    assertionsTotal,
    assertionsPassed,
    assertionsFailed,
  };

  const certPayload = {
    projectId: sourceProject.id,
    projectRevision: sourceProject.revision,
    overallPassed,
    summary,
    scenarios: scenarioResults,
  };
  const certificateSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(certPayload))
    .digest('hex');

  const mdLines: string[] = [
    `# Factory Acceptance Test (FAT) Commissioning Certificate`,
    ``,
    `- **Project**: ${sourceProject.name} (\`${sourceProject.id}\`, rev ${sourceProject.revision})`,
    `- **Executed At**: ${executedAt}`,
    `- **Overall Verdict**: ${overallPassed ? 'PASS' : 'FAIL'}`,
    `- **Scenarios**: ${scenariosPassed}/${scenarioResults.length} passed | **Assertions**: ${assertionsPassed}/${assertionsTotal} passed`,
    `- **Certificate SHA-256**: \`${certificateSha256}\``,
    ``,
  ];
  for (const sc of scenarioResults) {
    mdLines.push(`## ${sc.passed ? '[PASS]' : '[FAIL]'} ${sc.name} (\`${sc.id}\`)`);
    for (const st of sc.steps) {
      mdLines.push(`- **Step**: ${st.name} (${st.stepsExecuted} scan(s)) — ${st.passed ? 'PASS' : 'FAIL'}`);
      if (st.scriptErrors.length > 0) {
        mdLines.push(`  - Script/POU Errors: ${st.scriptErrors.join('; ')}`);
      }
      for (const a of st.assertions) {
        mdLines.push(
          `  - [${a.passed ? 'PASS' : 'FAIL'}] \`${a.kind}\` on \`${a.target}\`: expected \`${a.expected}\`, got \`${a.actual}\`${a.description ? ` — ${a.description}` : ''}`
        );
      }
    }
    mdLines.push('');
  }

  return {
    projectId: sourceProject.id,
    projectRevision: sourceProject.revision,
    executedAt,
    overallPassed,
    summary,
    scenarios: scenarioResults,
    certificateSha256,
    markdownReport: mdLines.join('\n'),
  };
}
