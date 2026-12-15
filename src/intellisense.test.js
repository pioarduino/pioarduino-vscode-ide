/**
 * Unit tests for src/intellisense.js
 *
 * Private helpers (detectPicolibcFlags, detectChipFamiliesFromEntries,
 * absolutizeIncludes, etc.) are tested indirectly through the exported
 * functions that exercise them, or via a thin re-export shim defined at
 * the bottom of this file using jest.mock module factories.
 */

import * as pioNodeHelpers from 'pioarduino-node-helpers';
import {
  applyBackendConfigDefaults,
  disposeAllIdfWatchers,
  disposeClangdCcWatcher,
  disposeIdfCcWatcher,
  ensureClangdArgs,
  ensureCompileCommands,
  fixupCompileCommands,
  getActiveBackend,
  getActiveBackendId,
  getActiveConflictedExtensionIds,
  invalidateIdfCache,
  isBackendExtensionInstalled,
  isIdfProject,
  warnIfBackendMissing,
  watchClangdCompileCommands,
  watchIdfCompileCommands,
} from './intellisense';
import { extension } from './main';
import { promises as fsMock } from 'fs';
import path from 'path';
import vscode from 'vscode';

jest.mock('vscode', () => jest.requireActual('../__mocks__/vscode'));

jest.mock('./constants', () => ({
  IS_WINDOWS: false,
  INTELLISENSE_BACKENDS: {
    cpptools: {
      id: 'cpptools',
      label: 'Microsoft C/C++ (cpptools)',
      extensionId: 'ms-vscode.cpptools',
      rescanCommand: 'C_Cpp.RescanWorkspace',
      configDefaults: {
        'C_Cpp.debugShortcut': false,
        'C_Cpp.intelliSenseEngine': 'default',
      },
    },
    clangd: {
      id: 'clangd',
      label: 'clangd (vscode-clangd)',
      extensionId: 'llvm-vs-code-extensions.vscode-clangd',
      rescanCommand: 'clangd.restart',
      configDefaults: {
        'C_Cpp.intelliSenseEngine': 'disabled',
        'clangd.detectExtensionConflicts': false,
      },
    },
  },
  getConflictedExtensionIds: jest.fn((backendId) => {
    const all = ['ms-vscode.cpptools', 'llvm-vs-code-extensions.vscode-clangd'];
    const active =
      backendId === 'clangd'
        ? 'llvm-vs-code-extensions.vscode-clangd'
        : 'ms-vscode.cpptools';
    return ['vsciot-vscode.vscode-arduino', ...all.filter((id) => id !== active)];
  }),
}));

jest.mock('./main', () => ({
  extension: {
    getConfiguration: jest.fn(),
    context: {
      workspaceState: {
        get: jest.fn(),
        update: jest.fn(),
      },
    },
  },
}));

jest.mock('./shellTokenize', () => jest.fn(() => []));

jest.mock('pioarduino-node-helpers', () => ({
  core: {
    getCoreDir: jest.fn(() => '/home/user/.platformio'),
    getCorePythonCommandOutput: jest.fn(),
  },
}));

jest.mock('fs', () => ({
  promises: {
    access: jest.fn(),
    stat: jest.fn(),
    readFile: jest.fn(),
    readdir: jest.fn(),
    writeFile: jest.fn(),
    mkdir: jest.fn(),
  },
}));

// ─── helpers ────────────────────────────────────────────────────────────────

function setBackend(id) {
  extension.getConfiguration.mockReturnValue(id === 'cpptools' ? null : id);
}

function setExtensionInstalled(installed) {
  vscode.extensions.getExtension.mockReturnValue(
    installed ? { id: 'mock' } : undefined,
  );
}

// ─── getActiveBackendId ──────────────────────────────────────────────────────

describe('getActiveBackendId', () => {
  afterEach(() => jest.clearAllMocks());

  it('returns "cpptools" when configuration is falsy', () => {
    extension.getConfiguration.mockReturnValue(null);
    expect(getActiveBackendId()).toBe('cpptools');
  });

  it('returns "clangd" when configuration is set to clangd', () => {
    extension.getConfiguration.mockReturnValue('clangd');
    expect(getActiveBackendId()).toBe('clangd');
  });

  it('returns "cpptools" when configuration is empty string', () => {
    extension.getConfiguration.mockReturnValue('');
    expect(getActiveBackendId()).toBe('cpptools');
  });
});

// ─── getActiveBackend ────────────────────────────────────────────────────────

describe('getActiveBackend', () => {
  afterEach(() => jest.clearAllMocks());

  it('returns the cpptools backend object by default', () => {
    setBackend('cpptools');
    const backend = getActiveBackend();
    expect(backend.id).toBe('cpptools');
    expect(backend.extensionId).toBe('ms-vscode.cpptools');
  });

  it('returns the clangd backend object when configured', () => {
    setBackend('clangd');
    const backend = getActiveBackend();
    expect(backend.id).toBe('clangd');
    expect(backend.extensionId).toBe('llvm-vs-code-extensions.vscode-clangd');
  });

  it('falls back to cpptools for an unknown backend id', () => {
    extension.getConfiguration.mockReturnValue('unknown-backend');
    const backend = getActiveBackend();
    expect(backend.id).toBe('cpptools');
  });
});

// ─── getActiveConflictedExtensionIds ─────────────────────────────────────────

describe('getActiveConflictedExtensionIds', () => {
  afterEach(() => jest.clearAllMocks());

  it('excludes the active backend extension from the conflict list', () => {
    setBackend('clangd');
    const ids = getActiveConflictedExtensionIds();
    expect(ids).not.toContain('llvm-vs-code-extensions.vscode-clangd');
    expect(ids).toContain('ms-vscode.cpptools');
  });

  it('always includes the arduino extension', () => {
    setBackend('cpptools');
    const ids = getActiveConflictedExtensionIds();
    expect(ids).toContain('vsciot-vscode.vscode-arduino');
  });
});

// ─── isBackendExtensionInstalled ─────────────────────────────────────────────

describe('isBackendExtensionInstalled', () => {
  afterEach(() => jest.clearAllMocks());

  it('returns true when the backend extension is present', () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    expect(isBackendExtensionInstalled()).toBe(true);
    expect(vscode.extensions.getExtension).toHaveBeenCalledWith(
      'llvm-vs-code-extensions.vscode-clangd',
    );
  });

  it('returns false when the backend extension is absent', () => {
    setBackend('clangd');
    setExtensionInstalled(false);
    expect(isBackendExtensionInstalled()).toBe(false);
  });
});

// ─── applyBackendConfigDefaults ──────────────────────────────────────────────

describe('applyBackendConfigDefaults', () => {
  let mockConfig;

  beforeEach(() => {
    mockConfig = {
      inspect: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
    };
    vscode.workspace.getConfiguration = jest.fn().mockReturnValue(mockConfig);
    vscode.ConfigurationTarget = { Global: 1 };
  });

  afterEach(() => jest.clearAllMocks());

  it('does nothing when the backend extension is not installed', async () => {
    setBackend('clangd');
    setExtensionInstalled(false);
    await applyBackendConfigDefaults();
    expect(mockConfig.update).not.toHaveBeenCalled();
  });

  it('sets config keys that are currently unset', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    mockConfig.inspect.mockReturnValue({
      globalValue: undefined,
      workspaceValue: undefined,
    });
    await applyBackendConfigDefaults();
    // clangd backend has two configDefaults keys
    expect(mockConfig.update).toHaveBeenCalledTimes(2);
    expect(mockConfig.update).toHaveBeenCalledWith(
      'C_Cpp.intelliSenseEngine',
      'disabled',
      1,
    );
    expect(mockConfig.update).toHaveBeenCalledWith(
      'clangd.detectExtensionConflicts',
      false,
      1,
    );
  });

  it('overwrites a key that was set by the other backend', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    // 'C_Cpp.intelliSenseEngine' was set to 'default' by cpptools backend
    mockConfig.inspect.mockImplementation((key) => ({
      globalValue: key === 'C_Cpp.intelliSenseEngine' ? 'default' : undefined,
      workspaceValue: undefined,
    }));
    await applyBackendConfigDefaults();
    expect(mockConfig.update).toHaveBeenCalledWith(
      'C_Cpp.intelliSenseEngine',
      'disabled',
      1,
    );
  });

  it('does not overwrite a key that was set by the user (not by another backend)', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    // User set 'C_Cpp.intelliSenseEngine' to 'Tag Parser' — not a backend default
    mockConfig.inspect.mockImplementation((key) => ({
      globalValue: key === 'C_Cpp.intelliSenseEngine' ? 'Tag Parser' : undefined,
      workspaceValue: undefined,
    }));
    await applyBackendConfigDefaults();
    expect(mockConfig.update).not.toHaveBeenCalledWith(
      'C_Cpp.intelliSenseEngine',
      expect.anything(),
      expect.anything(),
    );
  });
});

// ─── invalidateIdfCache ───────────────────────────────────────────────────────

describe('invalidateIdfCache', () => {
  afterEach(() => jest.clearAllMocks());

  it('runs without error when called with any project dir', () => {
    expect(() => invalidateIdfCache('/workspace/project')).not.toThrow();
  });

  it('can be called multiple times without error', () => {
    invalidateIdfCache('/workspace/project');
    invalidateIdfCache('/workspace/project');
    invalidateIdfCache('/workspace/other');
  });
});

// ─── disposeAllIdfWatchers ────────────────────────────────────────────────────

describe('disposeAllIdfWatchers', () => {
  afterEach(() => jest.clearAllMocks());

  it('runs without error when no watchers are registered', () => {
    expect(() => disposeAllIdfWatchers()).not.toThrow();
  });
});

// ─── disposeIdfCcWatcher / disposeClangdCcWatcher ────────────────────────────

describe('disposeIdfCcWatcher', () => {
  afterEach(() => jest.clearAllMocks());

  it('runs without error when no watcher is registered for the project', () => {
    expect(() => disposeIdfCcWatcher('/workspace/project')).not.toThrow();
  });
});

describe('disposeClangdCcWatcher', () => {
  afterEach(() => jest.clearAllMocks());

  it('runs without error when no watcher is registered for the project', () => {
    expect(() => disposeClangdCcWatcher('/workspace/project')).not.toThrow();
  });
});

// ─── watchClangdCompileCommands ───────────────────────────────────────────────

describe('watchClangdCompileCommands', () => {
  let mockWatcher;

  beforeEach(() => {
    mockWatcher = {
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    };
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue(mockWatcher);
    vscode.RelativePattern = jest.fn((base, pattern) => ({ base, pattern }));
  });

  afterEach(() => jest.clearAllMocks());

  it('does nothing when projectDir is falsy', () => {
    watchClangdCompileCommands('', jest.fn());
    expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled();
  });

  it('creates three file system watchers for the project', () => {
    watchClangdCompileCommands('/workspace/project', jest.fn());
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);
  });

  it('registers onDidDelete on each watcher', () => {
    watchClangdCompileCommands('/workspace/project', jest.fn());
    expect(mockWatcher.onDidDelete).toHaveBeenCalledTimes(3);
  });

  it('calls onMissing when a watcher fires onDidDelete', async () => {
    const onMissing = jest.fn().mockResolvedValue(undefined);
    watchClangdCompileCommands('/workspace/project', onMissing);
    // Simulate the delete event by calling the registered handler
    const handler = mockWatcher.onDidDelete.mock.calls[0][0];
    await handler();
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it('disposes previous watchers when called again for the same project', () => {
    watchClangdCompileCommands('/workspace/project', jest.fn());
    const firstDispose = mockWatcher.dispose;
    watchClangdCompileCommands('/workspace/project', jest.fn());
    // The composite disposable's dispose() calls each individual watcher's dispose()
    expect(firstDispose).toHaveBeenCalled();
  });
});

// ─── watchIdfCompileCommands ──────────────────────────────────────────────────

describe('watchIdfCompileCommands', () => {
  let mockWatcher;

  beforeEach(() => {
    mockWatcher = {
      onDidCreate: jest.fn(),
      onDidChange: jest.fn(),
      dispose: jest.fn(),
    };
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue(mockWatcher);
    vscode.RelativePattern = jest.fn((base, pattern) => ({ base, pattern }));
    fsMock.access.mockResolvedValue(undefined);
  });

  afterEach(() => jest.clearAllMocks());

  it('does nothing when projectDir is falsy', () => {
    watchIdfCompileCommands('', undefined, jest.fn());
    expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled();
  });

  it('creates exactly one watcher (project-root only) when no envDir is provided', () => {
    watchIdfCompileCommands('/workspace/project', undefined, jest.fn());
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(1);
  });

  it('still creates only one watcher (project-root only) even when envDir is provided', () => {
    watchIdfCompileCommands(
      '/workspace/project',
      '/workspace/project/.pio/build/env1',
      jest.fn(),
    );
    // The envDir compile_commands.json is intentionally not watched — only
    // the project-root file produced by `pio run -t compiledb` is used.
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(1);
  });

  it('calls onReady when the root watcher fires onCreate', async () => {
    const onReady = jest.fn().mockResolvedValue(undefined);
    watchIdfCompileCommands('/workspace/project', undefined, onReady);
    const handler = mockWatcher.onDidCreate.mock.calls[0][0];
    await handler();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('coalesces a second event that arrives while the first is still running', async () => {
    const onReady = jest.fn().mockResolvedValue(undefined);
    watchIdfCompileCommands('/workspace/project', undefined, onReady);
    // Both onDidCreate and onDidChange share the same handler — fire them
    // simultaneously: the second sets queued=true and returns immediately;
    // after the first completes, onReady is called once more for the
    // coalesced queued event.
    const createHandler = mockWatcher.onDidCreate.mock.calls[0][0];
    const changeHandler = mockWatcher.onDidChange.mock.calls[0][0];
    await Promise.all([createHandler(), changeHandler()]);
    // onReady is called once for the first event, then once more for the
    // coalesced queued event — total 2 calls, not 1 dropped.
    expect(onReady).toHaveBeenCalledTimes(2);
  });
});

// ─── isIdfProject ─────────────────────────────────────────────────────────────

describe('isIdfProject', () => {
  afterEach(() => {
    jest.clearAllMocks();
    // Clear the IDF cache between tests
    invalidateIdfCache('/workspace/project');
  });

  it('returns false when observer is null', async () => {
    expect(await isIdfProject(null, undefined)).toBe(false);
  });

  it('returns false when observer.revealActiveEnvironment returns null', async () => {
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue(null),
    };
    expect(await isIdfProject(observer, undefined)).toBe(false);
  });

  it('returns true when framework contains "espidf"', async () => {
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
      onDidChange: jest.fn(),
      onDidCreate: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    });
    vscode.RelativePattern = jest.fn();
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue('env1'),
    };
    pioNodeHelpers.core.getCorePythonCommandOutput.mockResolvedValue(
      JSON.stringify({ framework: 'espidf', resolverOk: true }),
    );
    const result = await isIdfProject(observer, undefined);
    expect(result).toBe(true);
  });

  it('returns false when framework is "arduino" (not IDF)', async () => {
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
      onDidChange: jest.fn(),
      onDidCreate: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    });
    vscode.RelativePattern = jest.fn();
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue('env1'),
    };
    pioNodeHelpers.core.getCorePythonCommandOutput.mockResolvedValue(
      JSON.stringify({ framework: 'arduino', resolverOk: true }),
    );
    const result = await isIdfProject(observer, undefined);
    expect(result).toBe(false);
  });

  it('falls back to filesystem check when Python subprocess fails', async () => {
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
      onDidChange: jest.fn(),
      onDidCreate: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    });
    vscode.RelativePattern = jest.fn();
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue('env1'),
    };
    pioNodeHelpers.core.getCorePythonCommandOutput.mockRejectedValue(
      new Error('subprocess failed'),
    );
    // sdkconfig exists → IDF project
    fsMock.access.mockResolvedValue(undefined);
    const result = await isIdfProject(observer, undefined);
    expect(result).toBe(true);
  });

  it('returns false when Python fails and no IDF filesystem markers exist', async () => {
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
      onDidChange: jest.fn(),
      onDidCreate: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    });
    vscode.RelativePattern = jest.fn();
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue('env1'),
    };
    pioNodeHelpers.core.getCorePythonCommandOutput.mockRejectedValue(
      new Error('subprocess failed'),
    );
    fsMock.access.mockRejectedValue(
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
    );
    const result = await isIdfProject(observer, undefined);
    expect(result).toBe(false);
  });

  it('caches the result and does not call Python twice for the same env', async () => {
    vscode.workspace.createFileSystemWatcher = jest.fn().mockReturnValue({
      onDidChange: jest.fn(),
      onDidCreate: jest.fn(),
      onDidDelete: jest.fn(),
      dispose: jest.fn(),
    });
    vscode.RelativePattern = jest.fn();
    const observer = {
      projectDir: '/workspace/project',
      revealActiveEnvironment: jest.fn().mockResolvedValue('env1'),
    };
    pioNodeHelpers.core.getCorePythonCommandOutput.mockResolvedValue(
      JSON.stringify({ framework: 'arduino', resolverOk: true }),
    );
    await isIdfProject(observer, undefined);
    await isIdfProject(observer, undefined);
    expect(pioNodeHelpers.core.getCorePythonCommandOutput).toHaveBeenCalledTimes(1);
  });
});

// ─── warnIfBackendMissing ─────────────────────────────────────────────────────

describe('warnIfBackendMissing', () => {
  beforeEach(() => {
    vscode.window.showWarningMessage = jest.fn().mockResolvedValue(undefined);
    vscode.commands.executeCommand = jest.fn();
    vscode.env = { appHost: 'desktop' };
  });

  afterEach(() => jest.clearAllMocks());

  it('does nothing when the backend extension is installed', () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    warnIfBackendMissing();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('shows a warning when the backend extension is missing', () => {
    setBackend('clangd');
    setExtensionInstalled(false);
    // Also mock getExtension for cpptools (used in the warning logic)
    vscode.extensions.getExtension.mockReturnValue(undefined);
    warnIfBackendMissing();
    expect(vscode.window.showWarningMessage).toHaveBeenCalled();
  });
});

// ─── Database freshness validation ─────────────────────────────────────────────

describe('Database freshness validation', () => {
  const projectDir = '/workspace/project';
  const clangdPath = path.join(projectDir, '.cache', 'clangd', 'compile_commands.json');
  const mockObserver = {
    rebuildIndex: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    vscode.window.showWarningMessage = jest.fn();
    console.info = jest.fn();
    console.warn = jest.fn();
    // Mock process.platform for non-Windows by default
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      writable: true,
    });
  });

  it('detects stale database with old project path', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const staleDb = [
      {
        directory: '/old/project/path',
        file: '/old/project/path/src/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(staleDb));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('stale'),
    );
  });

  it('reuses a database with an existing external working directory', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const db = [
      {
        directory: '/workspace/shared-build',
        file: '/workspace/shared-build/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((filePath) => {
      if (filePath === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      if (filePath === path.join('/workspace', 'shared-build')) {
        return { isDirectory: () => true };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(db));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining('Reusing existing'),
    );
  });

  it('does not warn when database paths match current project', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const freshDb = [
      {
        directory: '/workspace/project',
        file: '/workspace/project/src/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      if (path === projectDir) {
        return { isDirectory: () => true };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(freshDb));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining('Reusing existing'),
    );
  });

  it('handles JSON parse errors with user-facing warning', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue('invalid json');

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to validate'),
      expect.any(Error),
    );
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('could not be read or is invalid'),
    );
  });

  it('treats existing project subdirectories as current', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const validDb = [
      {
        directory: '/workspace/project/src',
        file: '/workspace/project/src/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((filePath) => {
      if (filePath === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      if (filePath === path.join(projectDir, 'src')) {
        return { isDirectory: () => true };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(validDb));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('detects a missing project subdirectory', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const db = [
      {
        directory: '/workspace/project/src',
        file: '/workspace/project/src/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(db));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('stale'),
    );
    expect(console.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Reusing existing'),
    );
  });

  it('treats entries without a directory as stale', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(
      JSON.stringify([{ file: '/workspace/project/main.cpp' }]),
    );

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('stale'),
    );
    expect(console.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Reusing existing'),
    );
  });

  it('treats a missing sibling working directory as stale', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const siblingDb = [
      {
        directory: '/workspace/sibling-project',
        file: '/workspace/sibling-project/src/main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(siblingDb));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('stale'),
    );
  });

  it('treats names like "..generated" as within project (not parent traversal)', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);

    const validDb = [
      {
        directory: '/workspace/project/..generated',
        file: '/workspace/project/..generated/header.h',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === clangdPath) {
        return { mtimeMs: Date.now() };
      }
      if (path === '/workspace/project/..generated') {
        return { isDirectory: () => true };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(validDb));

    await ensureCompileCommands(projectDir, mockObserver, undefined);

    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('checks normalized Windows working directories', async () => {
    setBackend('clangd');
    setExtensionInstalled(true);
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      writable: true,
    });

    const windowsProjectDir = 'c:\\workspace\\project';
    const windowsClangdPath = path.join(
      windowsProjectDir,
      '.cache',
      'clangd',
      'compile_commands.json',
    );

    const windowsDb = [
      {
        directory: 'C:\\Workspace\\Project',
        file: 'C:\\Workspace\\Project\\src\\main.cpp',
      },
    ];

    fsMock.stat.mockImplementation((path) => {
      if (path === windowsClangdPath) {
        return { mtimeMs: Date.now() };
      }
      if (path === windowsDb[0].directory) {
        return { isDirectory: () => true };
      }
      throw new Error('File not found');
    });
    fsMock.readFile.mockResolvedValue(JSON.stringify(windowsDb));

    await ensureCompileCommands(windowsProjectDir, mockObserver, undefined);

    // Confirm the test reached database reading
    expect(fsMock.readFile).toHaveBeenCalledWith(windowsClangdPath, 'utf8');
    // Should not warn because Windows comparison is case-insensitive
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });
});

describe('extension-managed clangd path cleanup', () => {
  const projectDir = '/workspace/project';
  const projectCoreCompiler =
    '/custom/core/packages/toolchain-esp32/bin/xtensa-esp32-elf-g++';
  const projectClangd = '/custom/core/packages/tool-clangd-esp/bin/clangd';
  const legacyCoreClangd = '/home/user/.platformio/packages/tool-clangd-esp/bin/clangd';
  const managedPathKey = 'intellisense.managedClangdPath';

  let state;
  let workspacePath;
  let config;

  beforeEach(() => {
    jest.clearAllMocks();
    state = new Map();
    workspacePath = undefined;
    extension.context.workspaceState.get.mockImplementation((key) => state.get(key));
    extension.context.workspaceState.update.mockImplementation(async (key, value) => {
      if (value === undefined) {
        state.delete(key);
      } else {
        state.set(key, value);
      }
    });
    config = {
      get: jest.fn((key) => (key === 'arguments' ? [] : undefined)),
      inspect: jest.fn((key) =>
        key === 'path' ? { workspaceValue: workspacePath } : { workspaceValue: [] },
      ),
      update: jest.fn(async (key, value) => {
        if (key === 'path') {
          workspacePath = value;
        }
      }),
    };
    vscode.workspace.getConfiguration.mockReturnValue(config);
    vscode.ConfigurationTarget = { Workspace: 1 };
    setExtensionInstalled(true);
    fsMock.access.mockImplementation(async (filePath) => {
      if (filePath === projectClangd) {
        return;
      }
      throw new Error('not found');
    });
  });

  it('clears a tracked project-core path without relying on current core resolution', async () => {
    setBackend('clangd');
    fsMock.readFile.mockResolvedValue(
      JSON.stringify([
        {
          directory: projectDir,
          file: path.join(projectDir, 'src', 'main.cpp'),
          arguments: [projectCoreCompiler],
        },
      ]),
    );

    await ensureClangdArgs(projectDir);

    expect(workspacePath).toBe(projectClangd);
    expect(state.get(managedPathKey)).toBe(projectClangd);

    // Cleanup must recognize the exact project-core path previously written
    // without re-reading the database or consulting the global-core fallback.
    setBackend('cpptools');
    await ensureClangdArgs(projectDir);

    expect(config.update).toHaveBeenCalledWith(
      'path',
      undefined,
      vscode.ConfigurationTarget.Workspace,
    );
    expect(workspacePath).toBeUndefined();
    expect(state.has(managedPathKey)).toBe(false);
    expect(fsMock.readFile).toHaveBeenCalledTimes(1);
    expect(pioNodeHelpers.core.getCoreDir).not.toHaveBeenCalled();
  });

  it('clears a tracked global-core path without resolving the project core', async () => {
    setBackend('cpptools');
    workspacePath = legacyCoreClangd;
    state.set(managedPathKey, legacyCoreClangd);

    await ensureClangdArgs(projectDir);

    expect(config.update).toHaveBeenCalledWith(
      'path',
      undefined,
      vscode.ConfigurationTarget.Workspace,
    );
    expect(workspacePath).toBeUndefined();
    expect(state.has(managedPathKey)).toBe(false);
    expect(fsMock.readFile).not.toHaveBeenCalled();
    expect(pioNodeHelpers.core.getCoreDir).not.toHaveBeenCalled();
  });

  it('preserves a user-configured path that differs from the tracked extension path', async () => {
    const userPath = '/custom/user/clangd';
    setBackend('cpptools');
    workspacePath = userPath;
    state.set(managedPathKey, legacyCoreClangd);

    await ensureClangdArgs(projectDir);

    expect(config.update).not.toHaveBeenCalledWith(
      'path',
      undefined,
      vscode.ConfigurationTarget.Workspace,
    );
    expect(workspacePath).toBe(userPath);
    expect(state.has(managedPathKey)).toBe(false);
  });

  it('preserves the selected packages directory spelling in query-driver globs', async () => {
    setBackend('clangd');
    const packagesDir = '/custom/core/Packages';
    fsMock.readFile.mockResolvedValue(
      JSON.stringify([
        {
          directory: projectDir,
          file: path.join(projectDir, 'src', 'main.cpp'),
          arguments: [`${packagesDir}/toolchain-esp32/bin/xtensa-esp32-elf-g++`],
        },
      ]),
    );

    await ensureClangdArgs(projectDir);

    expect(config.update).toHaveBeenCalledWith(
      'arguments',
      expect.arrayContaining([
        `--query-driver=${packagesDir}/toolchain-*/bin/*,${packagesDir}/tool-*/bin/*`,
      ]),
      vscode.ConfigurationTarget.Workspace,
    );
  });
});

// ─── fixupCompileCommands: ESP injection gating ───────────────────────────────

describe('fixupCompileCommands ESP injection gating', () => {
  const projectDir = '/workspace/rp2040-project';
  const sourcePath = path.join(projectDir, 'compile_commands.json');
  const destPath = path.join(projectDir, '.cache', 'clangd', 'compile_commands.json');
  const packagesDir = '/home/user/.platformio/packages';

  beforeEach(() => {
    jest.clearAllMocks();
    setBackend('clangd');
    setExtensionInstalled(true);
    vscode.window.showInformationMessage = jest.fn();
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      writable: true,
    });

    // The PIO packages dir contains the ESP frameworks (as it would on a
    // machine that also builds ESP projects) — the injections must still
    // not run for a non-ESP project.
    fsMock.readdir.mockImplementation((dirPath) => {
      if (dirPath === packagesDir) {
        return Promise.resolve([
          'framework-arduinoespressif32',
          'framework-arduinoespressif32-libs',
          'framework-arduinopico',
          'toolchain-rp2040-earlephilhower',
        ]);
      }
      return Promise.resolve([]);
    });
    // Let ESP framework paths "exist" so that, without the isEspressifEntries
    // gate, injectArduinoCoreIncludes would find cores/esp32/Arduino.h and
    // inject it into the RP2040 project entry.
    fsMock.access.mockImplementation((filePath) => {
      if (
        typeof filePath === 'string' &&
        filePath.includes('framework-arduinoespressif32')
      ) {
        return Promise.resolve();
      }
      return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    });
    fsMock.mkdir.mockResolvedValue(undefined);
    fsMock.writeFile.mockResolvedValue(undefined);
    fsMock.stat.mockImplementation((filePath) => {
      if (filePath === sourcePath) {
        return Promise.resolve({ isFile: () => true });
      }
      return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    });
  });

  it('does not inject Espressif includes for a non-ESP (RP2040) project', async () => {
    const db = [
      {
        directory: projectDir,
        file: 'src/main.cpp',
        arguments: [
          'arm-none-eabi-gcc',
          '-c',
          'src/main.cpp',
          '-I.pio/libdeps/env1/FastLED/src',
          '-I/home/user/.platformio/packages/framework-arduinopico/cores/rp2040',
          '-I/home/user/.platformio/packages/framework-arduinopico/variants/adafruit_feather_nrf52840',
          '-std=gnu++11',
          '-o',
          'main.cpp.o',
        ],
      },
    ];
    fsMock.readFile.mockImplementation((filePath) => {
      if (filePath === sourcePath) {
        return Promise.resolve(JSON.stringify(db));
      }
      return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    });

    await fixupCompileCommands(projectDir, undefined);

    expect(fsMock.writeFile).toHaveBeenCalledWith(
      destPath,
      expect.any(String),
      'utf-8',
    );
    const written = JSON.parse(fsMock.writeFile.mock.calls[0][1]);
    const allArgs = written.flatMap((e) => e.arguments || []).join('\0');
    expect(allArgs).not.toContain('framework-arduinoespressif32');
    expect(allArgs).not.toContain('cores/esp32');
    expect(allArgs).not.toContain('esp32-arduino-libs');
    expect(allArgs).not.toContain('CONFIG_IDF_TARGET_');
    // The project's own Arduino core include must be preserved.
    expect(allArgs).toContain('framework-arduinopico/cores/rp2040');
  });
});
