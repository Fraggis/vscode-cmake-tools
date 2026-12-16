import * as vscode from 'vscode';
import * as nls from 'vscode-nls';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { CoverageRunner } from '@cmt/config';
import { expandString } from '@cmt/expand';
import { EnvironmentUtils } from '@cmt/environmentVariables';
import * as logging from '@cmt/logging';
import * as proc from '@cmt/proc';
import * as util from '@cmt/util';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();
const log = logging.createLogger('coverage-runner');

export class CoverageRunnerError extends Error {
    constructor(message: string) {
        super(message);
    }
}

const processCloseTimeoutMs = 5000;

/**
 * Runs one CTest invocation through the configured coverage runner.
 * The runner exit code indicates coverage collection success; CTest test
 * outcomes are read from the fresh dashboard XML report.
 */
export async function executeCoverageRunner(
    driver: CMakeDriver, runner: CoverageRunner, ctestPath: string, ctestArgs: string[],
    testNames: string[], cancellation: vscode.CancellationToken, consumer: proc.OutputConsumer
): Promise<void> {
    if (!runner || typeof runner !== 'object' || Array.isArray(runner)
        || Object.keys(runner).some(key => key !== 'command' && key !== 'args' && key !== 'batch')
        || typeof runner.command !== 'string' || !runner.command.trim()
        || (runner.args !== undefined && (!Array.isArray(runner.args) || !runner.args.every(arg => typeof arg === 'string')))
        || (runner.batch !== undefined && typeof runner.batch !== 'boolean')) {
        throw new Error(localize('coverage.runner.invalid.configuration', 'Invalid coverage runner configuration.'));
    }

    const command = await expandString(runner.command, driver.expansionOptions);
    const args = await Promise.all((runner.args ?? []).map(arg => expandString(arg, driver.expansionOptions)));
    const environment = EnvironmentUtils.merge([
        await driver.getCTestCommandEnvironment(),
        { CMAKE_TOOLS_COVERAGE_TEST_NAMES: JSON.stringify(testNames) }
    ]);
    if (cancellation.isCancellationRequested) {
        return;
    }

    const child = driver.executeCommand(command, [...args, ctestPath, ...ctestArgs], consumer,
        { environment, cwd: driver.binaryDir });
    let termination: Promise<void> | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let cancellationResolve: (() => void) | undefined;
    const cancelled = new Promise<'cancelled'>(resolve => {
        cancellationResolve = () => resolve('cancelled');
    });
    let closeTimeoutResolve: (() => void) | undefined;
    const closeTimedOut = new Promise<'close-timeout'>(resolve => {
        closeTimeoutResolve = () => resolve('close-timeout');
    });
    const onExit = () => {
        closeTimer = setTimeout(() => closeTimeoutResolve?.(), processCloseTimeoutMs);
    };
    if (child.child && typeof child.child.once === 'function') {
        child.child.once('exit', onExit);
        if (child.child.exitCode !== null || child.child.signalCode !== null) {
            onExit();
        }
    }
    const terminate = () => {
        if (child.child && child.child.exitCode === null && child.child.signalCode === null && !termination) {
            termination = util.termProc(child.child).then(() => {}, error => {
                log.error(localize('coverage.runner.termination.failed', 'Failed to terminate the coverage runner: {0}', String(error)));
            });
        }
        cancellationResolve?.();
    };
    const cancellationHandler = cancellation.onCancellationRequested(terminate);
    try {
        if (cancellation.isCancellationRequested) {
            terminate();
        }
        const result = await Promise.race([child.result, cancelled, closeTimedOut]);
        if (result === 'cancelled' || cancellation.isCancellationRequested) {
            if (termination) {
                let timer: NodeJS.Timeout | undefined;
                await Promise.race([termination, new Promise<void>(resolve => {
                    timer = setTimeout(() => {
                        log.error(localize('coverage.runner.termination.timeout', 'Timed out terminating the coverage runner; child processes may still be running.'));
                        resolve();
                    }, processCloseTimeoutMs);
                })]);
                if (timer) {
                    clearTimeout(timer);
                }
            }
            child.child?.stdout?.destroy();
            child.child?.stderr?.destroy();
            return;
        }
        if (result === 'close-timeout') {
            child.child?.stdout?.destroy();
            child.child?.stderr?.destroy();
            throw new CoverageRunnerError(localize('coverage.runner.close.timeout', 'Coverage runner exited but its output streams did not close; child processes may still be running.'));
        }
        if (result.retc !== 0) {
            throw new CoverageRunnerError(localize('coverage.runner.process.failed', 'Coverage runner exited with code {0}: {1}', String(result.retc), result.stderr));
        }
    } finally {
        cancellationHandler.dispose();
        if (closeTimer) {
            clearTimeout(closeTimer);
        }
        child.child?.removeListener?.('exit', onExit);
    }
}
