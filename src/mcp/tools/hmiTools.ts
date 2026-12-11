/**
 * ISA-101 HMI Generation, P&ID Compilation, Spatial & Design Audits, SVG Rendering & Desktop UIA Bridge Tools.
 */

import { z } from "zod";
import {
  generateAutoLayoutScreenDetailed,
  instantiateFaceplate,
  renderScreenToSvg,
  validateHmiScreen,
} from "../hmiGenerator";
import {
  auditScreenSpatially,
  compileDesktopAutomationBridge,
  compileFullOpenProjectBridge,
  compilePidScreen,
  generateDesktopUiaCalibrator,
  getToolboxComponentsWithStyle,
  HAIWELL_GRAPHICS_LIBRARY_CATALOG,
  HAIWELL_GRAPHICS_LIBRARY_METADATA,
  HAIWELL_HMI_TOOLBOX,
  REAL_HAIWELL_350_TREE_NODES,
  solveAndRepairScreenLayout,
} from "../hmiSpatialEngine";
import { instantiateHmiTemplateDetailed } from "../hmiTemplates";
import { auditHmiScreenDesign, autoFixHmiScreenDesign, HMI_THEMES } from "../hmiDesignSystem";
import { runProjectSafetyAudit } from "../projectAuditAndExport";
import {
  DEFAULT_PROJECT_ID,
  defineTool,
  getOwnTag,
  INDUSTRY_DOMAINS,
  SCREEN_LEVELS,
  THEME_IDS,
  VISUAL_ROLES,
  WIDGET_PROPS_SCHEMA,
  WIDGET_TYPES,
  type HaiwellToolDefinition,
} from "./shared";

export const HMI_TOOLS: HaiwellToolDefinition[] = [
  // =========================================================================
  // 5. AUTOMATED ISA-101 HMI LAYOUTS & REUSABLE FACEPLATES
  // =========================================================================
  defineTool({
    name: 'haiwell_hmi_screen_generate',
    domain: 'hmi',
    haiwellFeature: 'Automated ISA-101 HMI Screen & Responsive Layout Generator',
    safetyTier: 'design',
    description:
      'Generate a collision-free Haiwell Cloud SCADA / Cloud HMI screen using 2D occupancy auto-layout (zero silent drops), touch-target >=44px checks, navigation verification, and optional SVG export.',
    inputSchema: z
      .object({
        projectId: z.string().default(DEFAULT_PROJECT_ID),
        screenId: z.string().regex(/^[a-z0-9_-]{2,48}$/),
        name: z.string().min(2).max(100),
        width: z.number().int().min(320).max(3840).default(1280),
        height: z.number().int().min(240).max(2160).default(800),
        layoutStandard: z
          .enum(['ISA_101_HIGH_PERFORMANCE', 'STANDARD_INDUSTRIAL', 'MOBILE_UNIFIED'])
          .default('ISA_101_HIGH_PERFORMANCE'),
        themeId: z.enum(THEME_IDS).optional(),
        industryDomain: z.enum(INDUSTRY_DOMAINS).optional(),
        screenLevel: z.enum(SCREEN_LEVELS).optional(),
        columns: z.number().int().min(1).max(8).default(4),
        includeAlarmBanner: z.boolean().default(true),
        includeNavBar: z.boolean().default(true),
        items: z
          .array(
            z.object({
              id: z.string().optional(),
              type: z.enum(WIDGET_TYPES),
              label: z.string().min(1).max(80),
              tagName: z.string().optional(),
              writeEnabled: z.boolean().default(false),
              targetScreenId: z.string().optional(),
              visualRole: z.enum(VISUAL_ROLES).optional(),
              unit: z.string().optional(),
              min: z.number().optional(),
              max: z.number().optional(),
              colSpan: z.number().int().min(1).max(8).default(1),
              rowSpan: z.number().int().min(1).max(3).default(1),
              props: WIDGET_PROPS_SCHEMA,
            })
          )
          .min(1)
          .optional(),
        sections: z
          .array(
            z.object({
              id: z.string().optional(),
              title: z.string().min(1).max(80),
              columns: z.number().int().min(1).max(6).default(2),
              colSpan: z.number().int().min(1).max(4).default(1),
              items: z
                .array(
                  z.object({
                    id: z.string().optional(),
                    type: z.enum(WIDGET_TYPES),
                    label: z.string().min(1).max(80),
                    tagName: z.string().optional(),
                    writeEnabled: z.boolean().default(false),
                    targetScreenId: z.string().optional(),
                    visualRole: z.enum(VISUAL_ROLES).optional(),
                    unit: z.string().optional(),
                    min: z.number().optional(),
                    max: z.number().optional(),
                    colSpan: z.number().int().min(1).max(6).default(1),
                    rowSpan: z.number().int().min(1).max(3).default(1),
                    props: WIDGET_PROPS_SCHEMA,
                  })
                )
                .min(1),
            })
          )
          .min(1)
          .optional(),
        returnSvg: z.boolean().default(false),
      })
      .refine((d) => (d.items && d.items.length > 0) || (d.sections && d.sections.length > 0), {
        message: 'Provide either non-empty items or non-empty sections.',
      }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      screenId: 'scr_pump_detail',
      name: 'Pump Loop Control',
      columns: 3,
      items: [
        { type: 'PUMP', label: 'Primary Pump 1', tagName: 'Pump1_Run_Cmd', writeEnabled: true },
        { type: 'NUMERIC_DISPLAY', label: 'Supply Temp', tagName: 'Supply_Temp_C', unit: '°C' },
        { type: 'BAR_GRAPH', label: 'Bypass Valve', tagName: 'Valve_Position_Pct', unit: '%', min: 0, max: 100 },
      ],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const { screen, overflowWidgets } = generateAutoLayoutScreenDetailed(input);
      const screenIds = new Set([...project.screens.map((s) => s.id), screen.id]);
      const validation = validateHmiScreen(screen, project.tags, {
        knownScreenIds: screenIds,
        targetHardware: project.targetHardware,
      });
      const visualAudit = auditHmiScreenDesign(screen, project.tags, {
        targetHardware: project.targetHardware,
      });
      const idx = project.screens.findIndex((s) => s.id === screen.id);
      if (idx >= 0) project.screens[idx] = screen;
      else project.screens.push(screen);
      store.saveProject(project);
      return {
        generated: true,
        overflowWidgets,
        screen,
        validation: {
          ...validation,
          valid: validation.valid && overflowWidgets.length === 0,
        },
        visualAudit,
        ...(input.returnSvg ? { svg: renderScreenToSvg(screen, project.tags) } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_widget_upsert',
    domain: 'hmi',
    haiwellFeature: 'Granular HMI Widget Placement, Touch-Target & Collision Check',
    safetyTier: 'design',
    description:
      'Add or update an individual HMI control widget on an existing Haiwell screen, validating bounds, collisions, touch-target dimensions, navigation links, and tag access rights.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().min(1),
      widget: z.object({
        id: z.string().min(1),
        type: z.enum(WIDGET_TYPES),
        label: z.string().min(1),
        x: z.number().int().min(0),
        y: z.number().int().min(0),
        width: z.number().int().min(16),
        height: z.number().int().min(16),
        tagName: z.string().optional(),
        writeEnabled: z.boolean().default(false),
        targetScreenId: z.string().optional(),
        parentGroupId: z.string().optional(),
        visualRole: z.enum(VISUAL_ROLES).optional(),
        unit: z.string().optional(),
        min: z.number().optional(),
        max: z.number().optional(),
        precision: z.number().int().min(0).max(6).optional(),
        props: WIDGET_PROPS_SCHEMA,
      }),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      screenId: 'scr_chiller_overview',
      widget: {
        id: 'w_deltat_readout',
        type: 'NUMERIC_DISPLAY',
        label: 'Plant Delta-T',
        x: 20,
        y: 350,
        width: 280,
        height: 90,
        tagName: 'Plant_DeltaT_C',
        unit: '°C',
      },
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const screen = project.screens.find((s) => s.id === input.screenId);
      if (!screen) throw new Error(`Screen "${input.screenId}" not found.`);
      const idx = screen.widgets.findIndex((w) => w.id === input.widget.id);
      if (idx >= 0) screen.widgets[idx] = input.widget;
      else screen.widgets.push(input.widget);
      const validation = validateHmiScreen(screen, project.tags, {
        knownScreenIds: new Set(project.screens.map((s) => s.id)),
        targetHardware: project.targetHardware,
      });
      const visualAudit = auditHmiScreenDesign(screen, project.tags, {
        targetHardware: project.targetHardware,
      });
      store.saveProject(project);
      return { upserted: true, screenId: screen.id, widgetCount: screen.widgets.length, validation, visualAudit };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_faceplate_manage',
    domain: 'hmi',
    haiwellFeature: 'Reusable Parameterized HMI Faceplate Templates',
    safetyTier: 'design',
    description:
      'Define reusable Haiwell HMI faceplate templates with {{PLACEHOLDER}} tag bindings or instantiate a faceplate onto a target screen with collision and tag validation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['DEFINE', 'INSTANTIATE', 'LIST']),
      faceplateId: z.string().optional(),
      name: z.string().optional(),
      width: z.number().int().min(40).default(240),
      height: z.number().int().min(40).default(120),
      tagPlaceholders: z.array(z.string()).default([]),
      widgets: z
        .array(
          z.object({
            type: z.enum(WIDGET_TYPES),
            label: z.string().min(1),
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: z.number().int().min(16),
            height: z.number().int().min(16),
            tagName: z.string().optional(),
            writeEnabled: z.boolean().default(false),
            visualRole: z.enum(VISUAL_ROLES).optional(),
            unit: z.string().optional(),
            min: z.number().optional(),
            max: z.number().optional(),
            precision: z.number().int().min(0).max(6).optional(),
            props: WIDGET_PROPS_SCHEMA,
          })
        )
        .optional(),
      targetScreenId: z.string().optional(),
      instanceId: z.string().optional(),
      originX: z.number().int().min(0).default(20),
      originY: z.number().int().min(0).default(460),
      tagPrefix: z.string().default('Pump1'),
      tagOverrides: z.record(z.string(), z.string()).default({}),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      action: 'LIST',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'LIST') {
        return { count: project.faceplates.length, faceplates: project.faceplates };
      }
      if (input.action === 'DEFINE') {
        if (!input.faceplateId || !input.name || !input.widgets?.length) {
          throw new Error('DEFINE requires faceplateId, name, and widgets.');
        }
        const tpl = {
          id: input.faceplateId,
          name: input.name,
          width: input.width,
          height: input.height,
          tagPlaceholders: input.tagPlaceholders,
          widgets: input.widgets,
        };
        const idx = project.faceplates.findIndex((f) => f.id === tpl.id);
        if (idx >= 0) project.faceplates[idx] = tpl;
        else project.faceplates.push(tpl);
        store.saveProject(project);
        return { defined: true, faceplate: tpl };
      }
      const tpl = project.faceplates.find((f) => f.id === input.faceplateId);
      if (!tpl) throw new Error(`Faceplate "${input.faceplateId}" not found.`);
      const scr = project.screens.find((s) => s.id === input.targetScreenId);
      if (!scr) throw new Error(`Target screen "${input.targetScreenId}" not found.`);
      const instId = input.instanceId ?? `${tpl.id}_${Date.now()}`;
      const expanded = instantiateFaceplate(tpl, instId, input.originX, input.originY, input.tagPrefix, input.tagOverrides);
      scr.widgets.push(...expanded);
      const validation = validateHmiScreen(scr, project.tags, {
        knownScreenIds: new Set(project.screens.map((s) => s.id)),
        targetHardware: project.targetHardware,
      });
      store.saveProject(project);
      return { instantiated: true, addedWidgets: expanded, validation };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_screen_render_svg',
    domain: 'hmi',
    haiwellFeature: 'Headless Vector SVG HMI Blueprint Generator',
    safetyTier: 'read',
    description:
      'Render any configured Haiwell HMI screen into a faithful SVG preview matching actual Haiwell surface colors, dark headers, text clipping, and widget geometry (set showDebugOverlay=true only to overlay widget type tags).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().default('scr_chiller_overview'),
      showDebugOverlay: z.boolean().default(false),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, screenId: 'scr_chiller_overview' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const screen = project.screens.find((s) => s.id === input.screenId);
      if (!screen) throw new Error(`Screen "${input.screenId}" not found.`);
      return {
        screenId: screen.id,
        name: screen.name,
        dimensions: { width: screen.width, height: screen.height },
        svg: renderScreenToSvg(screen, project.tags, { showDebugOverlay: input.showDebugOverlay }),
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_toolbox_catalog',
    domain: 'hmi',
    haiwellFeature: 'Haiwell Graphics Library Catalog & Modal Property Schema',
    safetyTier: 'read',
    description:
      'Return the verified machine-readable Haiwell Cloud SCADA Develop HMI component toolbox (display, control, P&ID equipment with port geometry, min touch dimensions, allowed PLC data types, documented modal Property Setting dialog fields, and live-calibration metadata for numbered Graphics library packs).',
    inputSchema: z.object({
      category: z
        .enum(['ALL', 'DISPLAY', 'CONTROL', 'PID_EQUIPMENT', 'CHART_HISTORIAN', 'ALARM_RECIPE', 'NAVIGATION'])
        .default('ALL'),
      compact: z.boolean().default(false),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    }),
    sampleInput: { category: 'PID_EQUIPMENT', compact: true, limit: 10 },
    handler: (input) => {
      const styled = getToolboxComponentsWithStyle();
      const filtered =
        input.category === 'ALL'
          ? styled
          : styled.filter((c) => c.category === input.category);
      const offset = input.offset ?? 0;
      const page = input.limit !== undefined ? filtered.slice(offset, offset + input.limit) : filtered.slice(offset);
      const hasMore = offset + page.length < filtered.length;
      const components = input.compact
        ? page.map((c) => ({
            type: c.type,
            category: c.category,
            haiwellToolboxName: c.haiwellToolboxName,
            defaultSize: c.defaultSize,
            minSize: c.minSize,
            allowedTagTypes: c.allowedTagTypes,
          }))
        : page;
      return {
        count: components.length,
        totalCount: filtered.length,
        ...(input.limit !== undefined || offset > 0
          ? {
              pagination: {
                offset,
                limit: input.limit ?? filtered.length,
                hasMore,
                nextOffset: hasMore ? offset + page.length : null,
              },
            }
          : {}),
        gridSnapPx: 8,
        minTouchPx: 48,
        graphicsLibraryPanelTitle: 'Graphics library',
        ...(input.compact
          ? { graphicsLibraryCategoryNames: Object.keys(HAIWELL_GRAPHICS_LIBRARY_CATALOG) }
          : {
              graphicsLibraryCategories: HAIWELL_GRAPHICS_LIBRARY_CATALOG,
              graphicsLibraryMetadata: HAIWELL_GRAPHICS_LIBRARY_METADATA,
            }),
        components,
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_pid_compile',
    domain: 'hmi',
    haiwellFeature: 'Semantic P&ID Process Flow Graph -> Collision-Free HMI Compiler',
    safetyTier: 'design',
    description:
      'Compile a declarative P&ID process flow graph (equipment nodes + directed fluid pipes, including recirculation return loops) into an 8px-snapped, collision-free HMI screen with exact 0px port-connected orthogonal pipelines, auto-attached telemetry callouts, ASCII occupancy map, and SVG blueprint—eliminating pixel guesswork and drag-and-drop errors.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().regex(/^[a-z0-9_-]{2,48}$/),
      name: z.string().min(2).max(100),
      width: z.number().int().min(480).max(3840).default(1280),
      height: z.number().int().min(320).max(2160).default(800),
      layoutStandard: z
        .enum(['ISA_101_HIGH_PERFORMANCE', 'STANDARD_INDUSTRIAL', 'MOBILE_UNIFIED'])
        .default('ISA_101_HIGH_PERFORMANCE'),
      industryDomain: z.enum(INDUSTRY_DOMAINS).optional(),
      screenLevel: z.enum(SCREEN_LEVELS).optional(),
      includeAlarmBanner: z.boolean().default(true),
      includeNavBar: z.boolean().default(true),
      nodes: z
        .array(
          z.object({
            id: z.string().regex(/^[a-zA-Z0-9_-]{2,48}$/),
            type: z.enum(['TANK', 'PUMP', 'VALVE', 'STATION', 'CONVEYOR', 'ACTUATOR', 'NUMERIC_DISPLAY', 'NUMERIC_INPUT', 'BIT_BUTTON', 'BIT_LAMP', 'GAUGE', 'BAR_GRAPH']),
            label: z.string().min(1).max(80),
            tagName: z.string().optional(),
            writeEnabled: z.boolean().default(false),
            visualRole: z.enum(VISUAL_ROLES).optional(),
            unit: z.string().optional(),
            min: z.number().optional(),
            max: z.number().optional(),
            calloutTagName: z.string().optional(),
            calloutLabel: z.string().optional(),
            calloutUnit: z.string().optional(),
          })
        )
        .min(1),
      edges: z
        .array(
          z.object({
            id: z.string().optional(),
            from: z.string().min(1),
            to: z.string().min(1),
            fluid: z.enum(['CHILLED_WATER', 'HOT_WATER', 'STEAM', 'AIR', 'CHEMICAL', 'PROCESS', 'RETURN', 'TRANSFER', 'SIGNAL']).default('PROCESS'),
            label: z.string().optional(),
            flowTagName: z.string().optional(),
          })
        )
        .default([]),
      returnSvg: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      screenId: 'scr_chiller_pid',
      name: 'Chiller Loop P&ID (Auto-Compiled)',
      nodes: [
        { id: 'tank_buffer', type: 'TANK', label: 'Buffer Tank', calloutTagName: 'Return_Temp_C', calloutLabel: 'Return Temp' },
        { id: 'pump_primary', type: 'PUMP', label: 'Primary Pump 1', tagName: 'Pump1_Run_Cmd', writeEnabled: true },
        { id: 'valve_bypass', type: 'VALVE', label: 'Bypass Valve', tagName: 'Valve_Position_Pct', writeEnabled: true, calloutTagName: 'Supply_Temp_C', calloutLabel: 'Supply Temp' },
      ],
      edges: [
        { from: 'tank_buffer', to: 'pump_primary', fluid: 'CHILLED_WATER', label: 'Suction' },
        { from: 'pump_primary', to: 'valve_bypass', fluid: 'CHILLED_WATER', label: 'Supply Header' },
        { from: 'valve_bypass', to: 'tank_buffer', fluid: 'RETURN', label: 'Return Loop' },
      ],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const compiled = compilePidScreen(input, project.tags, {
        knownScreenIds: new Set([...project.screens.map((s) => s.id), input.screenId]),
        targetHardware: project.targetHardware,
      });
      const idx = project.screens.findIndex((s) => s.id === compiled.screen.id);
      if (idx >= 0) project.screens[idx] = compiled.screen;
      else project.screens.push(compiled.screen);
      store.saveProject(project);
      return {
        compiled: true,
        screen: compiled.screen,
        portAttachmentProof: compiled.portAttachmentProof,
        spatialAudit: compiled.spatialAudit,
        ...(input.returnSvg ? { svg: compiled.svg } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_layout_solve',
    domain: 'hmi',
    haiwellFeature: 'Deterministic 8px-Grid Alignment, Touch-Target & Collision Auto-Repair Solver',
    safetyTier: 'design',
    description:
      'Automatically repair ANY overlapping, out-of-bounds, off-grid, or undersized (<48px touch) widgets on an existing Haiwell HMI screen via deterministic minimum-displacement packing and re-anchor P&ID pipes.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().min(1),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, screenId: 'scr_chiller_overview' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const idx = project.screens.findIndex((s) => s.id === input.screenId);
      if (idx < 0) throw new Error(`Screen "${input.screenId}" not found.`);
      const result = solveAndRepairScreenLayout(project.screens[idx], project.targetHardware);
      project.screens[idx] = result.screen;
      store.saveProject(project);
      const audit = auditScreenSpatially(result.screen, project.tags, {
        knownScreenIds: new Set(project.screens.map((s) => s.id)),
        targetHardware: project.targetHardware,
      });
      return {
        repaired: true,
        movedWidgets: result.movedWidgets,
        resizedForTouch: result.resizedForTouch,
        remainingCollisions: result.remainingCollisions,
        remainingOutOfBounds: result.remainingOutOfBounds,
        spatialAudit: audit,
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_spatial_verify',
    domain: 'hmi',
    haiwellFeature: 'Closed-Loop Spatial Proof & 2D ASCII Occupancy Map Verifier',
    safetyTier: 'read',
    description:
      'Run closed-loop spatial verification on any Haiwell HMI screen: proves 0px overlaps, checks >=44px touch targets, computes pairwise clearance and screen density %, verifies 0px pipe-to-port attachment, and returns a 48x18 ASCII occupancy map (plus optional SVG) so text-only and multimodal agents can visually inspect layout quality.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().default('scr_chiller_overview'),
      includeSvg: z.boolean().default(false),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, screenId: 'scr_chiller_overview' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const screen = project.screens.find((s) => s.id === input.screenId);
      if (!screen) throw new Error(`Screen "${input.screenId}" not found.`);
      const audit = auditScreenSpatially(screen, project.tags, {
        knownScreenIds: new Set(project.screens.map((s) => s.id)),
        targetHardware: project.targetHardware,
      });
      const visualAudit = auditHmiScreenDesign(screen, project.tags, {
        targetHardware: project.targetHardware,
      });
      return {
        ...audit,
        visualAudit,
        ...(input.includeSvg ? { svg: renderScreenToSvg(screen, project.tags) } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_design_audit',
    domain: 'hmi',
    haiwellFeature: 'HMI Visual Readability, WCAG Contrast, Text-Fit & S&P 500 Human-Factors Auditor + Auto-Fixer',
    safetyTier: 'design',
    description:
      'Audit one or all HMI screens in a project for visual readability defects (invisible text, low WCAG contrast, text overflow, panel-header overlap, sub-element overflow, touch targets) AND evidence-tagged industrial human-factors issues (red-green CVD color-only coding, alarm color dilution, Endsley SA L2/L3 process context, destructive-button proximity, screen density). Pass industryDomain (PROCESS_CONTINUOUS | DISCRETE_MANUFACTURING | HYBRID_BATCH_CPG) so checks adapt to your factory type instead of enforcing blind refinery dogma. Set autoFix=true to automatically repair visual defects.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().optional(),
      industryDomain: z
        .enum(['PROCESS_CONTINUOUS', 'DISCRETE_MANUFACTURING', 'HYBRID_BATCH_CPG'])
        .optional(),
      screenLevel: z
        .enum(['L1_OVERVIEW', 'L2_AREA', 'L3_DETAIL', 'L4_DIAGNOSTICS'])
        .optional(),
      autoFix: z.boolean().default(false),
      includeSvg: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      screenId: 'scr_chiller_overview',
      industryDomain: 'PROCESS_CONTINUOUS',
      autoFix: false,
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const targets = input.screenId
        ? project.screens.filter((s) => s.id === input.screenId)
        : project.screens;
      if (input.screenId && targets.length === 0) {
        throw new Error(`Screen "${input.screenId}" not found in project "${project.id}".`);
      }

      const appliedFixes: { screenId: string; fixes: string[] }[] = [];
      const screenReports = [];
      let mutated = false;

      for (const screen of targets) {
        const auditOpts = {
          targetHardware: project.targetHardware,
          ...(input.industryDomain ? { industryDomain: input.industryDomain } : {}),
          ...(input.screenLevel ? { screenLevel: input.screenLevel } : {}),
        };
        if (input.autoFix) {
          const repaired = autoFixHmiScreenDesign(screen, project.tags, auditOpts);
          if (repaired.appliedFixes.length > 0) {
            const idx = project.screens.findIndex((s) => s.id === screen.id);
            if (idx >= 0) project.screens[idx] = repaired.screen;
            appliedFixes.push({ screenId: screen.id, fixes: repaired.appliedFixes });
            mutated = true;
          }
          screenReports.push({
            ...repaired.auditAfter,
            fixesApplied: repaired.appliedFixes.length,
            ...(input.includeSvg ? { svg: renderScreenToSvg(repaired.screen, project.tags) } : {}),
          });
        } else {
          const report = auditHmiScreenDesign(screen, project.tags, auditOpts);
          screenReports.push({
            ...report,
            fixesApplied: 0,
            ...(input.includeSvg ? { svg: renderScreenToSvg(screen, project.tags) } : {}),
          });
        }
      }

      if (mutated) {
        store.saveProject(project);
      }

      const totalBlockingIssues = screenReports.reduce((sum, r) => sum + r.blockingCount, 0);
      const totalWarnings = screenReports.reduce((sum, r) => sum + r.warningCount, 0);
      const evidenceSummary = screenReports.reduce(
        (acc, r) => ({
          empiricalFact: acc.empiricalFact + r.evidenceSummary.empiricalFact,
          industryStandard: acc.industryStandard + r.evidenceSummary.industryStandard,
          practitionerOpinion: acc.practitionerOpinion + r.evidenceSummary.practitionerOpinion,
        }),
        { empiricalFact: 0, industryStandard: 0, practitionerOpinion: 0 }
      );

      return {
        projectId: project.id,
        themePresets: Object.keys(HMI_THEMES),
        playbookResource: 'haiwell://knowledge/hmi-engineering-playbook',
        valid: totalBlockingIssues === 0,
        totalBlockingIssues,
        totalWarnings,
        evidenceSummary,
        autoFixApplied: mutated,
        appliedFixes,
        screens: screenReports,
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_desktop_bridge_export',
    domain: 'hmi',
    haiwellFeature: 'Calibrated Haiwell Cloud Scada 3.50.x Windows UIA (pywinauto) Canvas & Property Modal Bridge',
    safetyTier: 'design',
    description:
      'Export a validated HMI screen for Haiwell Cloud Scada 3.50.x (*.hwdev, .NET WinForms) via BOTH (1) an intermediate layout plan manifest AND (2) a calibrated Windows UI Automation (pywinauto) script matching the real "Haiwell Cloud Scada[3.50.x]" window title, selecting components in Graphics library, drawing exact bounding boxes on the Display canvas, configuring documented Property Setting modal dialog fields, saving .hwdev (Ctrl+S), and triggering Offline Simulation (F6).',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      screenId: z.string().default('scr_chiller_overview'),
      windowTitleRegex: z.string().default('(?i)^Haiwell Cloud Scada\\[.*'),
      uiaMap: z
        .object({
          windowTitleRegex: z.string().optional(),
          projectBrowserAutoId: z.string().optional(),
          toolboxAutoId: z.string().optional(),
          canvasAutoId: z.string().optional(),
          propertyGridAutoId: z.string().optional(),
          toolboxTitle: z.string().optional(),
          propertyGridTitle: z.string().optional(),
          haiwellVersion: z.string().optional(),
        })
        .optional(),
      catalogOverrides: z.record(z.string(), z.string()).optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, screenId: 'scr_chiller_overview' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const screen = project.screens.find((s) => s.id === input.screenId);
      if (!screen) throw new Error(`Screen "${input.screenId}" not found.`);
      return compileDesktopAutomationBridge(screen, project.tags, {
        windowTitleRegex: input.windowTitleRegex,
        uiaMap: input.uiaMap,
        catalogOverrides: input.catalogOverrides,
        knownScreenIds: new Set(project.screens.map((s) => s.id)),
        targetHardware: project.targetHardware,
      });
    },
  }),

  defineTool({
    name: 'haiwell_desktop_uia_calibrate',
    domain: 'hmi',
    haiwellFeature: 'Live Windows UIA Calibrator for Haiwell Cloud Scada 3.50.x (.NET WinForms)',
    safetyTier: 'read',
    description:
      'Generate calibrate_haiwell_uia.py to inspect a live Haiwell Cloud Scada 3.50.x desktop window (all 22 Project browser nodes, Display canvas, Graphics library panel + visible catalog items) and output haiwell_uia_map.json + haiwell_graphics_catalog_dump.json, OR validate a captured UIA map before running desktop automation.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      action: z.enum(['GENERATE_SCRIPT', 'VALIDATE_MAP']).default('GENERATE_SCRIPT'),
      windowTitleRegex: z.string().default('(?i)^Haiwell Cloud Scada\\[.*'),
      capturedMap: z
        .object({
          windowTitleRegex: z.string().optional(),
          projectBrowserAutoId: z.string().optional(),
          toolboxAutoId: z.string().optional(),
          canvasAutoId: z.string().optional(),
          propertyGridAutoId: z.string().optional(),
          toolboxTitle: z.string().optional(),
          propertyGridTitle: z.string().optional(),
          haiwellVersion: z.string().optional(),
        })
        .optional(),
    }),
    sampleInput: { projectId: DEFAULT_PROJECT_ID, action: 'GENERATE_SCRIPT', windowTitleRegex: '(?i)^Haiwell Cloud Scada\\[.*' },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      if (input.action === 'VALIDATE_MAP' && !input.capturedMap) {
        throw new Error('VALIDATE_MAP requires capturedMap object from haiwell_uia_map.json.');
      }
      return {
        projectId: project.id,
        hwdevFileName: project.hwdevFileName,
        ...generateDesktopUiaCalibrator({
          windowTitleRegex: input.windowTitleRegex,
          capturedMap: input.capturedMap,
        }),
      };
    },
  }),

  defineTool({
    name: 'haiwell_hmi_template_instantiate',
    domain: 'hmi',
    haiwellFeature: 'Zero-Pixel-Math Hard-Coded ISA-101 HMI Screen Templates',
    safetyTier: 'design',
    description:
      'Instantiate a hard-coded, guaranteed zero-overlap ISA-101 HMI screen template (INDUSTRIAL_LINE_OVERVIEW, MULTI_STATION_PROCESS_FLOW, ALARMS_TRENDS_DIAGNOSTICS, STATION_IO_DETAIL, STATION_IO_MONITOR, MAIN_NAVIGATION_HUB, STATION_ALARMS_SIMPLE, EDGE_LOGGER_CONSOLE) using only semantic tag/title inputs. Eliminates manual x/y/width/height math and validates 0 collisions.',
    inputSchema: z.object({
      projectId: z.string().default(DEFAULT_PROJECT_ID),
      template: z.enum([
        'INDUSTRIAL_LINE_OVERVIEW',
        'MULTI_STATION_PROCESS_FLOW',
        'ALARMS_TRENDS_DIAGNOSTICS',
        'STATION_IO_DETAIL',
        'STATION_IO_MONITOR',
        'MAIN_NAVIGATION_HUB',
        'STATION_ALARMS_SIMPLE',
        'EDGE_LOGGER_CONSOLE',
      ]),
      screenId: z.string().regex(/^[a-zA-Z0-9_-]{2,64}$/),
      name: z.string().min(2).max(80),
      title: z.string().min(2).max(120),
      width: z.number().int().min(320).max(3840).default(1024),
      height: z.number().int().min(240).max(2160).default(600),
      themeId: z.enum(THEME_IDS).optional(),
      industryDomain: z.enum(INDUSTRY_DOMAINS).optional(),
      screenLevel: z.enum(SCREEN_LEVELS).optional(),
      panelTitles: z
        .object({
          left: z.string().min(1).max(80).optional(),
          middle: z.string().min(1).max(80).optional(),
          right: z.string().min(1).max(80).optional(),
          inputs: z.string().min(1).max(80).optional(),
          outputs: z.string().min(1).max(80).optional(),
          faults: z.string().min(1).max(80).optional(),
          alarms: z.string().min(1).max(80).optional(),
          history: z.string().min(1).max(80).optional(),
        })
        .optional(),
      eStopTag: z.string().optional(),
      navTabs: z
        .array(
          z.object({
            label: z.string().min(1),
            targetScreenName: z.string().min(1),
            targetWindowId: z.number().int().min(1).max(9999).optional(),
            active: z.boolean().optional(),
          })
        )
        .optional(),
      subtitle: z.string().optional(),
      brandingLogos: z
        .array(
          z.object({
            base64: z.string().min(1),
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
          })
        )
        .optional(),
      hubNavCards: z
        .array(
          z.object({
            label: z.string().min(1),
            targetScreenName: z.string().min(1),
            targetWindowId: z.number().int().min(1).max(9999).optional(),
            active: z.boolean().optional(),
          })
        )
        .optional(),
      commands: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      commIndicators: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
            invertDisplay: z.boolean().optional(),
          })
        )
        .optional(),
      leftReadouts: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            unit: z.string().optional(),
            precision: z.number().int().min(0).max(4).optional(),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      gauge: z
        .object({
          label: z.string().min(1),
          tagName: z.string().min(1),
          min: z.number().optional(),
          max: z.number().optional(),
          unit: z.string().optional(),
          precision: z.number().int().min(0).max(4).optional(),
        })
        .optional(),
      bar: z
        .object({
          label: z.string().min(1),
          tagName: z.string().min(1),
          min: z.number().optional(),
          max: z.number().optional(),
          unit: z.string().optional(),
        })
        .optional(),
      heroKpis: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            unit: z.string().optional(),
            precision: z.number().int().min(0).max(4).optional(),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      stationCycles: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            unit: z.string().optional(),
            precision: z.number().int().min(0).max(4).optional(),
          })
        )
        .optional(),
      ioIndicators: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
            invertDisplay: z.boolean().optional(),
          })
        )
        .optional(),
      includeAlarmTable: z.boolean().default(true),
      stations: z
        .array(
          z.object({
            title: z.string().min(1),
            icon: z.enum(['HWReactor25', 'HWCursor3', 'Motor1']),
            secondaryIcon: z.enum(['HWGear1']).optional(),
            tagName: z.string().optional(),
            ioIndicators: z
              .array(
                z.object({
                  label: z.string().min(1),
                  tagName: z.string().min(1),
                  role: z.enum(VISUAL_ROLES).optional(),
                  invertDisplay: z.boolean().optional(),
                })
              )
              .optional(),
            kpi: z
              .object({
                label: z.string().min(1),
                tagName: z.string().min(1),
                unit: z.string().optional(),
                precision: z.number().int().min(0).max(4).optional(),
              })
              .optional(),
          })
        )
        .optional(),
      transfers: z
        .array(
          z.object({
            label: z.string().min(1),
            fluid: z.enum(['TRANSFER', 'SIGNAL']),
            conveyorTagName: z.string().optional(),
          })
        )
        .optional(),
      quickCommands: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      bottomReadouts: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            unit: z.string().optional(),
            precision: z.number().int().min(0).max(4).optional(),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      trendTagName: z.string().optional(),
      runIdTagName: z.string().optional(),
      sequenceCounters: z
        .array(z.object({ label: z.string().min(1), tagName: z.string().min(1) }))
        .optional(),
      inputs: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
            invertDisplay: z.boolean().optional(),
          })
        )
        .optional(),
      outputs: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
          })
        )
        .optional(),
      outputIndicators: z
        .array(
          z.object({
            label: z.string().min(1),
            tagName: z.string().min(1),
            role: z.enum(VISUAL_ROLES).optional(),
            invertDisplay: z.boolean().optional(),
          })
        )
        .optional(),
      commTagName: z.string().min(1).optional(),
      commLabel: z.string().min(1).optional(),
      stationCounter: z
        .object({
          label: z.string().min(1),
          tagName: z.string().min(1),
          unit: z.string().optional(),
        })
        .optional(),
      returnSvg: z.boolean().default(false),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      template: 'INDUSTRIAL_LINE_OVERVIEW',
      screenId: 'scr_tpl_overview',
      name: 'Line_Overview',
      title: 'PLANT OVERVIEW',
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const { screen, warnings } = instantiateHmiTemplateDetailed(input);
      const knownScreenIds = new Set(project.screens.map((s) => s.id));
      knownScreenIds.add(screen.id);
      const validation = validateHmiScreen(screen, project.tags, {
        knownScreenIds,
        targetHardware: project.targetHardware,
      });
      const visualAudit = auditHmiScreenDesign(screen, project.tags, {
        targetHardware: project.targetHardware,
      });
      const existingIdx = project.screens.findIndex((s) => s.id === screen.id);
      if (existingIdx >= 0) project.screens[existingIdx] = screen;
      else project.screens.push(screen);
      if (!project.startupScreenId) project.startupScreenId = screen.id;
      store.saveProject(project);
      return {
        screen,
        validation,
        visualAudit,
        ...(warnings.length > 0 ? { templateWarnings: warnings } : {}),
        ...(input.returnSvg ? { svg: renderScreenToSvg(screen, project.tags) } : {}),
      };
    },
  }),

  defineTool({
    name: 'haiwell_open_project_bridge_export',
    domain: 'hmi',
    haiwellFeature: 'Full Open-.hwdev Project Windows UIA Automator (Devices, Variables, Tasks, Events, Displays)',
    safetyTier: 'design',
    description:
      'Compile an entire safety-verified Haiwell Cloud Scada 3.50.x project into a single Windows UIA automation bundle for an already-open blank .hwdev window, covering all 5 core sections: Devices (4-tab Property Setting dialog), Variables (Device Variable grid / Batch Add), Tasks (Strict-ES5 clipboard paste), Events (Event selection modal), and Displays (Graphics library canvas draw + component Property Setting modal). Refuses export if deploymentReady is false.',
    inputSchema: z.object({
      projectId: z.string().min(2).default(DEFAULT_PROJECT_ID),
      sections: z
        .array(z.enum(['devices', 'variables', 'tasks', 'events', 'displays']))
        .min(1)
        .default(['devices', 'variables', 'tasks', 'events', 'displays']),
      existingProjectMode: z.enum(['BLANK', 'MERGE', 'REPLACE_DISPLAYS']).default('BLANK'),
      deleteScreenNames: z.array(z.string().min(1)).default([]),
      windowTitleRegex: z.string().min(3).default('(?i)^Haiwell Cloud Scada\\[.*'),
      uiaMap: z
        .object({
          windowTitleRegex: z.string().optional(),
          projectBrowserAutoId: z.string().optional(),
          toolboxAutoId: z.string().optional(),
          canvasAutoId: z.string().optional(),
          propertyGridAutoId: z.string().optional(),
        })
        .optional(),
      catalogOverrides: z.record(z.string(), z.string()).optional(),
    }),
    sampleInput: {
      projectId: DEFAULT_PROJECT_ID,
      sections: ['devices', 'variables', 'tasks', 'events', 'displays'],
    },
    handler: (input, store) => {
      const project = store.getProject(input.projectId);
      const audit = runProjectSafetyAudit(project);
      if (!audit.deploymentReady) {
        throw new Error(
          `SAFETY_BLOCK: Project "${project.id}" failed safety audit (critical=${audit.counts.critical}, high=${audit.counts.high}). Fix critical/high findings before exporting the open-project desktop bridge.`
        );
      }
      return compileFullOpenProjectBridge(project, {
        sections: input.sections,
        existingProjectMode: input.existingProjectMode,
        deleteScreenNames: input.deleteScreenNames,
        windowTitleRegex: input.windowTitleRegex,
        uiaMap: input.uiaMap,
        catalogOverrides: input.catalogOverrides,
      });
    },
  }),
];
