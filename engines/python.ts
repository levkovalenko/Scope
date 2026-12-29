// Compiled against Microsoft's Pyright 1.1.407. See build-python.sh.
import { TestFileSystem } from './src/tests/harness/vfs/filesystem';
import { PyrightFileSystem } from './src/pyrightFileSystem';
import { PartialStubService } from './src/partialStubService';
import { createServiceProvider } from './src/common/serviceProviderExtensions';
import { UriEx } from './src/common/uri/uriUtils';
import { NullConsole } from './src/common/console';
import { NoAccessHost } from './src/common/host';
import { ConfigOptions } from './src/common/configOptions';
import { Program } from './src/analyzer/program';
import { ImportResolver } from './src/analyzer/importResolver';
import { ParseTreeWalker } from './src/analyzer/parseTreeWalker';
import { ParseNodeType } from './src/parser/parseNodes';
import {
  isClass,
  isFunction,
  isInstantiableClass,
  isOverloaded,
  OverloadedType,
  isUnion,
} from './src/analyzer/types';
import { getDirectoryPath, normalizeSlashes } from './src/common/pathUtils';

import { convertOffsetToPosition } from './src/common/positionUtils';
export function analyze(files, emit, stats, advance) {
  // Pyright sees a case-sensitive virtual volume, never the user's Python installation.
  const vfs = new TestFileSystem(false, { cwd: normalizeSlashes('/') });
  const put = (path, text) => {
    vfs.mkdirpSync(getDirectoryPath(normalizeSlashes(path)));
    vfs.writeFileSync(UriEx.file(path), text);
  };
  const names = new Map();
  for (const f of files) {
    put(f.path, f.text);
    names.set(UriEx.file(f.path).key, f);
  }
  for (const [path, text] of Object.entries(require('./stdlib.json')))
    put('/typeshed/stdlib/' + path, text);
  const fs = new PyrightFileSystem(vfs);
  const sp = createServiceProvider(vfs, fs, new NullConsole(), new PartialStubService(fs));
  const options = new ConfigOptions(UriEx.file('/repo'));
  options.typeshedPath = UriEx.file('/typeshed');
  options.defaultExtraPaths = [UriEx.file('/repo/src')];
  const program = new Program(new ImportResolver(sp, options, new NoAccessHost()), options, sp);
  program.setTrackedFiles(files.map((f) => UriEx.file(f.path)));
  for (const file of files) {
    const uri = UriEx.file(file.path);
    program.getBoundSourceFileInfo(uri);
    const parsed = program.getParseResults(uri);
    const tree = parsed?.parserOutput.parseTree;
    if (!tree) continue;
    const ev = program.evaluator!;
    const show = (t) => ev.printType(t).slice(0, 200);
    class Calls extends ParseTreeWalker {
      reference(expr, proof) {
        if (!expr) return;
        try {
          let owner = file.id;
          for (let parent = expr.parent; parent; parent = parent.parent) {
            if (parent.nodeType === ParseNodeType.Function || parent.nodeType === ParseNodeType.Class) {
              const id = file.anchors.get(parent.d.name.start);
              if (id != null) {
                owner = id;
                break;
              }
            }
          }
          const type =
            proof === 'extends' ? ev.getTypeOfExpression(expr).type : ev.getTypeOfAnnotation(expr);
          const line = convertOffsetToPosition(expr.start, parsed.tokenizerOutput.lines).line + 1;
          const seen = new Set();
          function add(t, depth = 0) {
            if (!t || depth > 5 || seen.has(t)) return;
            seen.add(t);
            if (isUnion(t)) {
              for (const sub of t.priv.subtypes) add(sub, depth + 1);
              return;
            }
            if (!isClass(t)) return;
            const declaration = t.shared.declaration;
            const dest = declaration && names.get(declaration.uri.key);
            const id = dest?.anchors.get(declaration.node.d.name?.start);
            if (id != null && id !== owner) stats.references.push([owner, id, line, proof]);
            if (proof === 'annotation') for (const sub of t.priv.typeArgs || []) add(sub, depth + 1);
          }
          add(type);
        } catch {
          stats.errors++;
        }
      }
      visitFunction(n) {
        this.reference(n.d.returnAnnotation, 'annotation');
        for (const param of n.d.params) this.reference(param.d.annotation, 'annotation');
        return true;
      }
      visitClass(n) {
        for (const arg of n.d.arguments) if (!arg.d.name) this.reference(arg.d.valueExpr, 'extends');
        return true;
      }
      visitTypeAnnotation(n) {
        this.reference(n.d.annotation, 'annotation');
        return true;
      }
      visitCall(n) {
        try {
          if (!file.sites.has(n.start + n.length)) return true;
          const expr = n.d.leftExpr;
          const callee = ev.getTypeOfExpression(expr).type;
          const target = isOverloaded(callee) ? OverloadedType.getImplementation(callee) : callee;
          if (!target || (!isFunction(target) && !isInstantiableClass(target))) return true;
          const declaration = target.shared.declaration;
          const dest = declaration && names.get(declaration.uri.key);
          const id = dest?.anchors.get(declaration.node.d.name?.start);
          if (id == null) return true;
          let receiver = '';
          if (expr.nodeType === ParseNodeType.MemberAccess) {
            const type = ev.getTypeOfExpression(expr.d.leftExpr).type;
            if (isUnion(type)) return true;
            receiver = show(type);
          }
          emit(
            file,
            n.start + n.length,
            id,
            receiver,
            show(callee),
            show(ev.getTypeOfExpression(n).type),
          );
        } catch {
          stats.errors++;
        }
        return true;
      }
    }
    new Calls().walk(tree);
    advance();
  }
  program.dispose();
}
