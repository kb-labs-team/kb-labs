/**
 * User interaction tools
 */

import * as readline from 'node:readline';
import type { Tool, ToolContext } from '../../types.js';

export function hasInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
}

/**
 * Ask user a question (interactive mode only)
 */
export function createAskUserTool(_context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'ask_user',
        description: 'Ask the user a question and wait for their response. Use when you need clarification or additional information.',
        parameters: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: 'Question to ask the user',
            },
          },
          required: ['question'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const question = input.question as string;

      if (!hasInteractiveTerminal()) {
        return {
          success: false,
          error: 'No interactive terminal. Ask in the final response and wait for an explicit user decision.',
        };
      }

      // Interactive mode: ask user
      return new Promise(resolve => {
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });

        rl.question(`\n❓ ${question}\n> `, answer => {
          rl.close();

          if (!answer || answer.trim() === '') {
            resolve({
              success: false,
              error: 'No answer provided',
            });
          } else {
            resolve({
              success: true,
              output: answer.trim(),
            });
          }
        });
      });
    },
  };
}
