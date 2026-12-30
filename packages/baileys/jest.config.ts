/** @jest-config-loader esbuild-register */
import type { Config } from 'jest'

const config: Config = {
	preset: 'ts-jest/presets/default-esm',
	testEnvironment: 'node',
	// a worker keeps some memory of every test file it ran, so start a new one before it runs out
	workerIdleMemoryLimit: '1GB',
	roots: ['<rootDir>/src'],
	testMatch: ['<rootDir>/src/**/*.test.ts'],
	extensionsToTreatAsEsm: ['.ts'],
	moduleNameMapper: {
		'^(\\.{1,2}/.*)\\.js$': '$1',
	},
	transform: {
		'^.+\\.tsx?$': [
			'ts-jest',
			{
				useESM: true,
				tsconfig: {
					module: 'esnext',
					allowJs: true,
					verbatimModuleSyntax: false,
					allowImportingTsExtensions: false,
				},
			},
		],
		'^.+\\.js$': [
			'ts-jest',
			{
				useESM: true,
				tsconfig: {
					module: 'esnext',
					allowJs: true,
					verbatimModuleSyntax: false,
				},
			},
		],
	},
	transformIgnorePatterns: [
		'node_modules/(?!(protococktail|long|@types/long|baileys-core)/)',
	],
}

export default config
