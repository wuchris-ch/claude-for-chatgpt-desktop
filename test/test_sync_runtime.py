"""Regression coverage for copying plugins between independent desktop homes."""
import json
import pathlib
import shutil
import sys
import tempfile
try:
    import tomllib
except ImportError:
    tomllib = None
import io
import sqlite3
import unittest
import unittest.mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]/'scripts'))
from sync_runtime import (provider_key, set_app_provider, refresh_capabilities, enable_standalone_search, set_standalone_search, model_catalog,
                          app_provider_url, follow_window_provider, move_threads)


class PluginIsolationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='bridge-plugin-test-')
        self.addCleanup(self.temporary.cleanup)
        self.root = pathlib.Path(self.temporary.name)
        self.source = self.root/'home/.codex'
        self.codex = self.root/'Claude for ChatGPT Desktop/codex'
        self.source.mkdir(parents=True)
        self.codex.mkdir(parents=True)
        template={'tool_mode':'code_mode_only','slug':'gpt-fixture','model_messages':{'instructions_template':'You are Codex, a coding agent.\nBe helpful.'}}
        (self.source/'models_cache.json').write_text(json.dumps({'models':[{'tool_mode':None},template]}))
        (self.codex/'config.toml').write_text('model_reasoning_effort = "medium"\n')

    def package(self, name='unified-computer-use', version='99.0.1', descriptor=None):
        package = self.source/'plugins/cache/openai-bundled'/name/version
        (package/'.codex-plugin').mkdir(parents=True)
        (package/'.codex-plugin/plugin.json').write_text(json.dumps({'name':name,'version':version}))
        root = str(self.source)
        descriptor = descriptor or {'mcpServers':{'cua_repl':{
            'command':root+'/plugins/.plugin-appserver/codex',
            'cwd':str(package),
            'args':['--config', root+'/browser/config.toml', 'file://'+root+'/browser/config.toml'],
            'enabled':True,
            'env':{
                'CODEX_HOME':root,
                'NODE_REPL_TRUSTED_CODE_PATHS':root+':/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules',
                'SKY_CUA_SERVICE_PATH':root+'/computer-use/Codex Computer Use.app',
                'NESTED_JSON':json.dumps({'script':root+'/helper.mjs'}),
                'HOME_ALIASES':['~/.codex/a', '$HOME/.codex/b', '${HOME}/.codex/c'],
                'UNRELATED':root+'-backup/helper',
            },
        }}}
        (package/'.mcp.json').write_text(json.dumps(descriptor,indent=2)+'\n')
        return package

    def destination(self, package):
        return self.codex/package.relative_to(self.source)

    def test_new_computer_use_version_is_rebased_before_publish(self):
        package = self.package()
        original = (package/'.mcp.json').read_bytes()
        result = refresh_capabilities(self.source,self.codex)
        config = json.loads((self.destination(package)/'.mcp.json').read_text())['mcpServers']['cua_repl']
        root = str(self.codex)
        self.assertEqual(config['command'],root+'/plugins/.plugin-appserver/codex')
        self.assertEqual(config['cwd'],str(self.destination(package)))
        self.assertEqual(config['args'],['--config',root+'/browser/config.toml',self.codex.as_uri()+'/browser/config.toml'])
        self.assertEqual(config['env']['CODEX_HOME'],root)
        self.assertEqual(config['env']['NODE_REPL_TRUSTED_CODE_PATHS'],root+':/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules')
        self.assertEqual(config['env']['SKY_CUA_SERVICE_PATH'],root+'/computer-use/Codex Computer Use.app')
        self.assertEqual(json.loads(config['env']['NESTED_JSON'])['script'],root+'/helper.mjs')
        self.assertEqual(config['env']['HOME_ALIASES'],[root+'/a',root+'/b',root+'/c'])
        self.assertEqual(config['env']['UNRELATED'],str(self.source)+'-backup/helper')
        self.assertTrue(config['enabled'])
        self.assertEqual(result['mcp_descriptors_rewritten'],1)
        self.assertEqual((package/'.mcp.json').read_bytes(),original)
        self.assertTrue((self.codex/'config.toml').read_text().startswith('model_reasoning_effort = "medium"\n'))
        self.assertIn('web_search = "disabled"',(self.codex/'config.toml').read_text())
        model = json.loads((self.codex/'models.json').read_text())['models'][0]
        self.assertEqual(model['slug'],'claude-fable')
        self.assertTrue(model['supports_search_tool'])
        self.assertEqual(refresh_capabilities(self.source,self.codex)['mcp_descriptors_rewritten'],0)

    def entry(self, slug, priority, version='v2', tools=('send_user_message_async','clock'), visibility='list', prompt='base'):
        return {'slug':slug,'tool_mode':'code_mode_only','visibility':visibility,'priority':priority,'multi_agent_version':version,
                'experimental_supported_tools':list(tools),'supports_reasoning_effort_updates':False,
                'model_messages':{'instructions_template':'You are Codex, a coding agent.\n'+prompt}}

    def cache(self, where, *models):
        (where/'models_cache.json').write_text(json.dumps({'models':list(models)}))

    def claude(self):
        return json.loads((self.codex/'models.json').read_text())['models'][0]

    def test_the_claude_models_copy_the_entry_that_turns_on_the_most_not_the_first(self):
        # A ChatGPT account's list in November 2026: a hidden fallback model came first.
        self.cache(self.source, self.entry('gpt-reserve',1,'v1',(),'hide'), self.entry('gpt-6-luna',2), self.entry('gpt-5.6-terra',3,'v2',()), self.entry('gpt-5.6-luna',4,'v1',()))
        result = refresh_capabilities(self.source,self.codex)
        self.assertEqual(result['model_template'],'gpt-6-luna')
        claude = self.claude()
        self.assertEqual(claude['multi_agent_version'],'v2')
        self.assertEqual(claude['experimental_supported_tools'],['send_user_message_async','clock'])
        # Effort changes stay in the history the engine sends, whatever the copied entry says.
        self.assertTrue(claude['supports_reasoning_effort_updates'])
        self.assertTrue(claude['slug'].startswith('claude-'))

    def test_a_list_with_only_weaker_entries_keeps_the_last_choice(self):
        self.cache(self.source, self.entry('gpt-6.1-sol',1,prompt='flagship'))
        refresh_capabilities(self.source,self.codex)
        before = (self.codex/'models.json').read_text()
        self.cache(self.source, self.entry('gpt-reserve',1,'v1',(),'hide'), self.entry('gpt-5.6-luna',2,'v1',()))
        result = refresh_capabilities(self.source,self.codex)
        self.assertEqual(result['model_template'],'gpt-6.1-sol')
        self.assertFalse(result['model_catalog_refreshed'])
        self.assertEqual((self.codex/'models.json').read_text(),before)

    def test_an_equal_entry_in_the_current_list_replaces_the_saved_one(self):
        self.cache(self.source, self.entry('gpt-6.1-sol',1,prompt='old prompt'))
        refresh_capabilities(self.source,self.codex)
        self.cache(self.source, self.entry('gpt-7-sol',1,prompt='new prompt'))
        result = refresh_capabilities(self.source,self.codex)
        self.assertEqual(result['model_template'],'gpt-7-sol')
        self.assertIn('new prompt',self.claude()['model_messages']['instructions_template'])
        self.assertNotIn('You are Codex',self.claude()['model_messages']['instructions_template'])

    def test_the_windows_own_list_counts_and_the_bridges_entries_are_never_copied(self):
        # Picker mode writes Claude entries into the app's list. Another tool mode is not usable.
        picker = self.entry('claude-fable',1); other = {**self.entry('gpt-other',1),'tool_mode':'direct'}
        self.cache(self.source, picker, other, self.entry('gpt-reserve',2,'v1',(),'hide'))
        self.cache(self.codex, self.entry('gpt-6.1-sol',1))
        self.assertEqual(refresh_capabilities(self.source,self.codex)['model_template'],'gpt-6.1-sol')

    def test_a_list_without_a_code_mode_entry_says_so(self):
        self.cache(self.source, {'slug':'gpt-other','tool_mode':'direct'})
        with self.assertRaisesRegex(RuntimeError,'No code-mode model found'):
            refresh_capabilities(self.source,self.codex)

    def test_app_tools_and_existing_copies_are_repaired(self):
        package = self.package('codex-app-tools')
        dest = self.destination(package)
        shutil.copytree(package,dest)
        result = refresh_capabilities(self.source,self.codex)
        self.assertEqual(result['plugins_added'],[])
        self.assertEqual(result['mcp_descriptors_rewritten'],1)
        self.assertEqual(json.loads((dest/'.mcp.json').read_text())['mcpServers']['cua_repl']['cwd'],str(dest))

    def test_isolated_only_version_is_repaired(self):
        package = self.package()
        dest = self.destination(package)
        shutil.copytree(package,dest)
        shutil.rmtree(package)
        result = refresh_capabilities(self.source,self.codex)
        self.assertEqual(result['mcp_descriptors_rewritten'],1)
        self.assertEqual(json.loads((dest/'.mcp.json').read_text())['mcpServers']['cua_repl']['env']['CODEX_HOME'],str(self.codex))

    def test_unrewritable_source_reference_blocks_publish(self):
        # Unknown descriptor keys are not changed speculatively. They must cause
        # a visible failure rather than allow a source-home path into the cache.
        package = self.package(descriptor={'mcpServers':{str(self.source)+'/unexpected-key':{}}})
        with self.assertRaisesRegex(RuntimeError,'still references the original Codex home'):
            refresh_capabilities(self.source,self.codex)
        self.assertFalse(self.destination(package).exists())
        self.assertEqual(list((self.codex/'plugins/.bridge-sync-staging').iterdir()),[])

    def test_symlinked_descriptor_cannot_write_into_main_instance(self):
        package = self.package()
        file = package/'.mcp.json'
        external = self.root/'external-mcp.json'
        file.rename(external)
        before = external.read_bytes()
        file.symlink_to(external)
        with self.assertRaisesRegex(RuntimeError,'symlinked MCP descriptor'):
            refresh_capabilities(self.source,self.codex)
        self.assertFalse(self.destination(package).exists())
        self.assertEqual(external.read_bytes(),before)

    def test_search_settings_are_idempotent_and_preserve_other_preferences(self):
        config=self.codex/'config.toml'
        config.write_text('model_reasoning_effort = "low"\nweb_search = "disabled"\n\n[features]\nstandalone_web_search = false\nmemories = false\n\n[model_providers.claude_bridge]\nname = "Claude"\nsupports_standalone_web_search = false\n\n[model_providers.claude_bridge.http_headers]\nX-Claude-Bridge-Key = "fixture-key"\n')
        config.chmod(0o600)
        self.assertTrue(enable_standalone_search(self.codex))
        result=config.read_text()
        for expected in ['web_search = "live"','standalone_web_search = true','supports_standalone_web_search = true','model_reasoning_effort = "low"','memories = false','X-Claude-Bridge-Key = "fixture-key"']:
            self.assertIn(expected,result)
        self.assertEqual(result.count('[features]'),1)
        self.assertEqual(result.count('[model_providers.claude_bridge]'),1)
        self.assertFalse(enable_standalone_search(self.codex))
        self.assertEqual(config.stat().st_mode&0o777,0o600)

    def test_search_is_opt_in_and_can_be_turned_off_again(self):
        config=self.codex/'config.toml'
        refresh_capabilities(self.source,self.codex,web_search=True)
        self.assertIn('standalone_web_search = true',config.read_text())
        refresh_capabilities(self.source,self.codex)
        result=config.read_text()
        for expected in ['web_search = "disabled"','standalone_web_search = false','supports_standalone_web_search = false','model_reasoning_effort = "medium"']:
            self.assertIn(expected,result)
        self.assertFalse(set_standalone_search(self.codex,False))

    def test_catalog_lists_each_claude_model_with_its_own_levels_and_window(self):
        refresh_capabilities(self.source,self.codex)
        models={m['slug']:m for m in json.loads((self.codex/'models.json').read_text())['models']}
        self.assertEqual(list(models),['claude-fable','claude-opus','claude-opus-5-5','claude-sonnet','claude-haiku'])
        fable,opus,_,sonnet,haiku=models.values()
        self.assertEqual([x['effort'] for x in fable['supported_reasoning_levels']],['low','medium','high','xhigh','max'])
        self.assertEqual([x['effort'] for x in opus['supported_reasoning_levels']],['low','medium','high','xhigh','max'])
        self.assertEqual((fable['default_reasoning_level'],opus['default_reasoning_level'],sonnet['default_reasoning_level']),('high','medium','medium'))
        self.assertEqual([x['effort'] for x in haiku['supported_reasoning_levels']],['low','medium','high','xhigh','max'])
        self.assertEqual(haiku['default_reasoning_level'],'medium')
        self.assertEqual([(m['context_window'],m['auto_compact_token_limit']) for m in models.values()],[(500000,400000)]*5)
        self.assertEqual([m['priority'] for m in models.values()],[1,2,3,4,5])
        self.assertTrue(haiku['model_messages']['instructions_template'].startswith('You are Claude Haiku 5.5, running as the main assistant in ChatGPT Desktop.'))
        self.assertTrue(haiku['model_messages']['instructions_template'].endswith('\nBe helpful.'))
        self.assertEqual([m['display_name'] for m in models.values()],['Claude Fable 5.2','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5'])

    def test_a_model_without_efforts_gets_one_fixed_level(self):
        template={'slug':'gpt-fixture','tool_mode':'code_mode_only','priority':7,'input_modalities':['text','image'],'model_messages':{'instructions_template':'You are Codex, a coding agent.\nRules.'},'service_tiers':['flex']}
        [entry]=model_catalog(template,{'default':'h','models':[{'slug':'h','claude_model':'claude-haiku-4-5-20251001','display_name':'Claude Haiku 4.5','efforts':[],'context_window':200000}]})
        self.assertEqual(entry['supported_reasoning_levels'],[{'effort':'medium','description':'Fixed: this model has no effort setting'}])
        self.assertEqual((entry['default_reasoning_level'],entry['context_window'],entry['auto_compact_token_limit']),('medium',200000,160000))

    def test_a_replaced_model_gets_a_hidden_copy_of_its_replacement(self):
        template = {'slug': 'gpt', 'tool_mode': 'code_mode_only'}
        model = {'slug': 'claude-new', 'claude_model': 'claude-new', 'display_name': 'New', 'efforts': ['high'], 'context_window': 500000}
        entries = model_catalog(template, {'default': 'claude-new', 'models': [{**model, 'previous_slugs': ['claude-old']}]})
        self.assertEqual([(m['slug'], m['visibility'], m['display_name']) for m in entries], [('claude-new', 'list', 'New'), ('claude-old', 'hide', 'New')])

    def test_names_follow_the_versions_the_bridge_recorded(self):
        state=self.codex.parent/'sessions'
        state.mkdir()
        (state/'started-models.json').write_text(json.dumps({'claude-fable':'claude-fable-5-5','claude-opus':'claude-sonnet-5-5'}))
        refresh_capabilities(self.source,self.codex)
        models={m['slug']:m for m in json.loads((self.codex/'models.json').read_text())['models']}
        self.assertEqual([m['display_name'] for m in models.values()],['Claude Fable 5.5','Claude Opus 5.6','Claude Opus 5.5','Claude Sonnet 5.6','Claude Haiku 5.5'])
        self.assertTrue(models['claude-fable']['model_messages']['instructions_template'].startswith('You are Claude Fable 5.5, running'))
        (state/'started-models.json').write_text('not json')
        refresh_capabilities(self.source,self.codex)
        self.assertEqual(json.loads((self.codex/'models.json').read_text())['models'][0]['display_name'],'Claude Fable 5.2')

    def test_missing_model_list_explains_what_to_do(self):
        (self.source/'models_cache.json').unlink()
        with self.assertRaisesRegex(RuntimeError,'Open the ChatGPT app once'):
            refresh_capabilities(self.source,self.codex)


class AppProviderTests(unittest.TestCase):
    """New chats reach the bridge through the app's own provider, so the app shows dictation."""
    KEY = 'AZQLNBomdte7YldDsmgV25qTOMu3Jc_hJu_EihHrYRY'
    URL = 'http://127.0.0.1:19480/k/'+KEY+'/v1'
    CONFIG = ('model = "claude-opus"\nmodel_provider = "claude_bridge"\nmodel_reasoning_effort = "high"\n\n'
              '[features]\nstandalone_web_search = true\n\n[model_providers.claude_bridge]\nname = "Claude"\n'
              'base_url = "http://127.0.0.1:19480/v1"\n\n[model_providers.claude_bridge.http_headers]\nX-Claude-Bridge-Key = "fixture-secret"\n')

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='bridge-provider-test-')
        self.addCleanup(self.temporary.cleanup)
        self.codex = pathlib.Path(self.temporary.name)
        self.config = self.codex/'config.toml'
        self.config.write_text(self.CONFIG)
        self.config.chmod(0o600)

    def root(self):
        text = self.config.read_text()
        return text[:text.index('[features]')]

    def test_key_matches_the_bridge(self):
        # test/app-provider.test.mjs checks providerKey against the same value.
        self.assertEqual(provider_key('fixture-secret'), self.KEY)

    def test_switching_on_selects_the_app_provider_and_is_idempotent(self):
        self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        root = self.root()
        self.assertNotIn('model_provider', root)
        self.assertIn('openai_base_url = "'+self.URL+'"\n', root)
        text = self.config.read_text()
        for kept in ['model = "claude-opus"', 'model_reasoning_effort = "high"', '[model_providers.claude_bridge]',
                     'X-Claude-Bridge-Key = "fixture-secret"', 'standalone_web_search = true']:
            self.assertIn(kept, text)
        self.assertEqual(text.count('openai_base_url'), 1)
        self.assertFalse(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)

    def test_the_port_comes_from_the_caller(self):
        set_app_provider(self.codex, 'fixture-secret', enabled=True, port=19999)
        self.assertIn('http://127.0.0.1:19999/k/', self.root())

    def test_switching_off_keeps_the_url_so_saved_chats_stay_on_the_bridge(self):
        set_app_provider(self.codex, 'fixture-secret', enabled=True)
        self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=False))
        root = self.root()
        self.assertIn('openai_base_url = "'+self.URL+'"\n', root)
        self.assertIn('model_provider = "claude_bridge"\n', root)
        self.assertEqual(root.count('openai_base_url'), 1)
        self.assertFalse(set_app_provider(self.codex, 'fixture-secret', enabled=False))
        self.assertIn('[model_providers.claude_bridge.http_headers]', self.config.read_text())

    def test_switching_off_before_ever_switching_on_adds_the_url(self):
        self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=False))
        self.assertIn('openai_base_url = "'+self.URL+'"\n', self.root())
        self.assertIn('model_provider = "claude_bridge"\n', self.root())

    def test_another_openai_base_url_is_left_alone(self):
        self.config.write_text('openai_base_url = "https://proxy.example/v1"\n' + self.CONFIG)
        before = self.config.read_text()
        self.assertFalse(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        self.assertEqual(self.config.read_text(), before)
        self.assertFalse(set_app_provider(self.codex, 'fixture-secret', enabled=False))
        self.assertEqual(self.config.read_text(), before)

    def test_a_picker_setting_copied_by_an_older_setup_is_replaced(self):
        self.config.write_text('# Added by claude-for-chatgpt-desktop. Remove with: python3 scripts/picker.py uninstall\n'
                               'openai_base_url = "http://127.0.0.1:19480/g/gateway-key/backend-api/codex"\n' + self.CONFIG)
        self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        root = self.root()
        self.assertNotIn('gateway-key', root)
        self.assertNotIn('# Added by', root)
        self.assertEqual(root.count('openai_base_url'), 1)
        self.assertIn(self.URL, root)

    def test_a_new_token_replaces_the_old_key(self):
        set_app_provider(self.codex, 'fixture-secret', enabled=True)
        self.assertTrue(set_app_provider(self.codex, 'rotated-secret', enabled=True))
        root = self.root()
        self.assertEqual(root.count('openai_base_url'), 1)
        self.assertIn(provider_key('rotated-secret'), root)

    @unittest.skipIf(tomllib is None, 'needs Python 3.11')
    def test_awkward_files_keep_both_settings_in_the_root_table(self):
        for head in ['# use """ for long text\n', "# it's ok\n", 'notes = [\n  [1, 2],\n]\n', 'a = "# \\" [ not a comment"\n',
                     "b = '''\n[x]\n'''\n", 'c = """\n[y]\n"""""\n']:
            self.config.write_text(head + self.CONFIG)
            self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=False))
            data = tomllib.loads(self.config.read_text())
            self.assertEqual((data['model_provider'], data['openai_base_url']), ('claude_bridge', self.URL), head)
            self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=True))
            data = tomllib.loads(self.config.read_text())
            self.assertNotIn('model_provider', data, head)
            self.assertEqual(data['openai_base_url'], self.URL, head)
            self.assertIn('claude_bridge', data['model_providers'], head)

    @unittest.skipIf(tomllib is None, 'needs Python 3.11')
    def test_a_file_that_cannot_be_updated_safely_is_left_alone(self):
        broken = 'x = """\nnever closed\n' + self.CONFIG
        self.config.write_text(broken)
        self.assertFalse(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        self.assertEqual(self.config.read_text(), broken)

    @unittest.skipIf(tomllib is None, 'needs Python 3.11')
    def test_search_settings_use_a_features_table_defined_by_a_dotted_key(self):
        for root in ['features.memories = false\n', 'features . goals = true\n']:
            self.config.write_text(root + 'web_search = "live"\n' + self.CONFIG.replace('[features]\nstandalone_web_search = true\n\n', ''))
            set_standalone_search(self.codex, False)
            data = tomllib.loads(self.config.read_text())
            self.assertEqual(data['features']['standalone_web_search'], False, root)
            self.assertEqual(data['web_search'], 'disabled')

    def test_search_settings_stay_out_of_a_multi_line_string(self):
        instructions = 'developer_instructions = """\n[not a table]\n"""\n'
        self.config.write_text(instructions + 'web_search = "live"\n' + self.CONFIG)
        set_standalone_search(self.codex, False)
        text = self.config.read_text()
        self.assertTrue(text.startswith(instructions))
        self.assertIn('\nweb_search = "disabled"\n', text)

    def test_a_multi_line_string_with_a_bracket_line_stays_intact(self):
        instructions = 'developer_instructions = """\n[not a table]\nmodel_note = 1\n"""\n'
        self.config.write_text(instructions + self.CONFIG)
        self.assertTrue(set_app_provider(self.codex, 'fixture-secret', enabled=True))
        text = self.config.read_text()
        self.assertTrue(text.startswith(instructions))
        self.assertLess(text.index('"""\nmodel = '), text.index('openai_base_url'))
        self.assertLess(text.index('openai_base_url'), text.index('[features]'))
        self.assertNotIn('model_provider', text[:text.index('[features]')])



class ThreadProviderTests(unittest.TestCase):
    """ChatGPT desktop 26.1029 resumes a chat only on the provider the window selects."""
    THREADS = [('legacy', 'claude_bridge', 0), ('archived', 'claude_bridge', 1), ('new', 'openai', 0), ('own', 'other_gateway', 0)]

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='bridge-threads-test-')
        self.addCleanup(self.temporary.cleanup)
        self.codex = pathlib.Path(self.temporary.name)
        (self.codex/'config.toml').write_text(AppProviderTests.CONFIG)
        self.state = self.codex/'state_5.sqlite'
        db = sqlite3.connect(str(self.state))
        db.execute('pragma journal_mode=wal')
        # The columns and trigger the app's state database has around a chat's provider.
        db.execute('create table threads (id text primary key, model_provider text not null, archived integer not null,'
                   ' updated_at integer not null, updated_at_ms integer)')
        db.execute('create trigger threads_updated_at_ms_after_update after update of updated_at on threads'
                   ' begin update threads set updated_at_ms = new.updated_at * 1000 where id = new.id; end')
        db.executemany('insert into threads values (?, ?, ?, 1790000000, 1790000000000)', self.THREADS)
        db.commit()
        db.close()
        # An older database the app no longer reads, and a file without the table, are no reason to fail.
        sqlite3.connect(str(self.codex/'state_4.sqlite')).close()

    def providers(self):
        db = sqlite3.connect(str(self.state))
        try:
            return dict(db.execute('select id, model_provider from threads'))
        finally:
            db.close()

    def test_chats_follow_the_window_provider_both_ways(self):
        set_app_provider(self.codex, 'fixture-secret', enabled=True)
        self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 2)
        self.assertEqual(self.providers(), {'legacy': 'openai', 'archived': 'openai', 'new': 'openai', 'own': 'other_gateway'})
        self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 0)
        set_app_provider(self.codex, 'fixture-secret', enabled=False)
        self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 3)
        self.assertEqual(self.providers(), {'legacy': 'claude_bridge', 'archived': 'claude_bridge', 'new': 'claude_bridge', 'own': 'other_gateway'})

    def test_moving_a_chat_keeps_its_place_in_the_sidebar(self):
        set_app_provider(self.codex, 'fixture-secret', enabled=True)
        follow_window_provider(self.codex, 'fixture-secret')
        db = sqlite3.connect(str(self.state))
        try:
            self.assertEqual(set(db.execute('select updated_at, updated_at_ms from threads')), {(1790000000, 1790000000000)})
        finally:
            db.close()

    def test_chats_stay_when_the_window_reaches_something_else(self):
        before = self.providers()
        # The claude_bridge provider with no URL for the app's provider: its chats would reach OpenAI.
        self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 0)
        config = self.codex/'config.toml'
        bare = AppProviderTests.CONFIG.replace('model_provider = "claude_bridge"\n', '')
        for text in ['openai_base_url = "https://proxy.example/v1"\n' + bare,
                     'openai_base_url = "%s"\n' % app_provider_url('another-secret') + bare,
                     'openai_base_url = "http://127.0.0.1:19480/g/%s/v1"\n' % AppProviderTests.KEY + bare,
                     'openai_base_url = "%s"\n' % app_provider_url('fixture-secret') + AppProviderTests.CONFIG.replace('"claude_bridge"\nmodel_reasoning', '"other_gateway"\nmodel_reasoning')]:
            config.write_text(text)
            self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 0, text)
            self.assertEqual(self.providers(), before)
        config.unlink()
        self.assertEqual(follow_window_provider(self.codex, 'fixture-secret'), 0)

    def test_a_busy_database_is_reported_and_left_as_it_was(self):
        holder = sqlite3.connect(str(self.state), isolation_level=None)
        holder.execute('begin immediate')
        try:
            with unittest.mock.patch('sys.stderr', new_callable=io.StringIO) as stderr:
                self.assertEqual(move_threads(self.codex, 'openai', timeout=0.1), 0)
            self.assertIn('state_5.sqlite keep their provider', stderr.getvalue())
        finally:
            holder.execute('rollback')
            holder.close()
        self.assertEqual(self.providers()['legacy'], 'claude_bridge')


if __name__ == '__main__':
    unittest.main()
