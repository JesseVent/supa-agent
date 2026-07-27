import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'wxt'

const __dirname = dirname(fileURLToPath(import.meta.url))
const chromeProfile = '.wxt/chrome-data'
mkdirSync(chromeProfile, { recursive: true })
// Remove stale Chrome singleton locks so WXT can launch a fresh CDP instance
for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
	try {
		unlinkSync(join(chromeProfile, f))
	} catch {}
}

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'))

// Workspace aliases for monorepo packages (point to source entry files)
const workspaceAliases = {
	'@supa-agent/bridge-events': join(__dirname, '../bridge-events/src/index.ts'),
	'@supa-agent/core': join(__dirname, '../core/src/SupaAgentCore.ts'),
	'@supa-agent/llms': join(__dirname, '../llms/src/index.ts'),
	'@supa-agent/page-controller': join(__dirname, '../page-controller/src/PageController.ts'),
	'@supa-agent/ui': join(__dirname, '../ui/src/index.ts'),
	'@supa-agent/skill-router': join(__dirname, '../skill-router/src/client.ts'),
}

// See https://wxt.dev/api/config.html
export default defineConfig({
	srcDir: 'src',
	modules: ['@wxt-dev/module-react'],
	runner: {
		disabled: true,
	},
	dev: {
		server: {
			port: 3200,
		},
	},
	webExt: {
		chromiumProfile: chromeProfile,
		keepProfileChanges: true,
		chromiumArgs: ['--hide-crash-restore-bubble', '--no-first-run'],
	},
	vite: () => ({
		plugins: [tailwindcss()],
		resolve: {
			alias: workspaceAliases,
		},
		define: {
			__VERSION__: JSON.stringify(pkg.version),
			// React Fast Refresh globals — no-op in contexts where the runtime isn't injected
			$RefreshReg$: '(() => {})',
			$RefreshSig$: '(() => (type) => type)',
		},
		optimizeDeps: {
			force: true,
		},
		build: {
			minify: false,
			chunkSizeWarningLimit: 2000,
			cssCodeSplit: true,
			rollupOptions: {
				onwarn: (message, handler) => {
					// Do NOT suppress EVAL warnings: PageController.executeJavascript
					// intentionally uses eval(), and we want it to stay visible.
					handler(message)
				},
			},
		},
	}),
	outDir: 'output',
	zip: {
		artifactTemplate: 'supa-agent-{{version}}-{{browser}}.zip',
	},
	manifest: {
		default_locale: 'en',
		key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqbzT0iTYeYlnCvDJIGDnGU8oarJgZILDzSfLi/ufuSxXEPDKuMyD892GhvrMCZNVHS11Sh6NYUOc/PcUOhtaR2urHtcNkrpSJNV10zUamY7fxBdVEkOucfyLu8INVy+teis62MoRWYPaUPkfZUjrLGW8MsZ9aFzARfu9GGDEp2EAYsWDN6w6vyz9LJ82pm542EWnVT4MjmDPgvYFCWGBtaU/dfHD+GAX6URJFapsCvryVURKJ+76c/GO9/I3EX1IBfbY6dec78bLCMvVxiTmiv36KyGPwX1OpakW8IiCpXWdbAxjm+plbYlp5t5zTyyoE3sOSFeXsBH0Kg27o8GcvQIDAQAB',
		name: '__MSG_extName__',
		description: '__MSG_extDescription__',
		homepage_url: 'https://github.com/JesseVent/supa-agent',
		permissions: ['tabs', 'tabGroups', 'sidePanel', 'storage', 'identity', 'activeTab'],
		// Required (not optional) so the content script is injected on every page,
		// which is needed both for agent control and for the always-on privacy masker.
		host_permissions: ['<all_urls>', 'https://mcp.supabase.com/*'],
		icons: {
			64: 'assets/supa-agent-64.png',
		},
		action: {
			default_title: '__MSG_extActionTitle__',
		},
		web_accessible_resources: [
			{
				resources: ['main-world.js'],
				matches: ['*://*/*'],
			},
		],
		side_panel: {
			default_path: 'sidepanel/index.html',
		},
		externally_connectable: {
			matches: ['http://localhost/*'],
		},
	},
})
