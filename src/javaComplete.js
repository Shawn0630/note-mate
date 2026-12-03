// Heuristic Java completion — NOT real type inference.
//
// It parses the cell's code for declarations (`Type name` in fields /
// locals / params, `var x = new Type(...)`, `import` lines, class
// names) and offers (a) member completions on `expr.` when the
// receiver's type is known, from a baked-in member list for the common
// JDK classes, and (b) identifier completions for declared names,
// class names and keywords on a bare prefix.
//
// Known limits (heuristic, by design): no real type inference beyond
// declarations; chained receivers (`a.b.`) do not resolve — only the
// last identifier before the dot is looked up; `this.` offers declared
// methods but not fields; unknown receivers complete to nothing.
// The full IntelliSense answer is Eclipse JDT LS — a persistent JVM
// language server plus an LSP client, ~200MB distribution, a JVM that
// must stay running and a protocol client in the browser/server —
// that is the upgrade path when this stops being enough.

// [name, type, description, isStatic]
const M = (name, type, description, isStatic = false) => ({ name, type, description, static: isStatic });

const OBJECT_MEMBERS = [
  M('toString', 'method', 'String toString()'),
  M('equals', 'method', 'boolean equals(Object obj)'),
  M('hashCode', 'method', 'int hashCode()'),
  M('getClass', 'method', 'Class<?> getClass()'),
  M('wait', 'method', 'void wait()'),
  M('notify', 'method', 'void notify()'),
  M('notifyAll', 'method', 'void notifyAll()'),
];

// Static members are marked; instance completion hides them, class-name
// completion hides the instance ones.
const MEMBERS = {
  String: [
    M('length', 'method', 'int length()'),
    M('charAt', 'method', 'char charAt(int index)'),
    M('substring', 'method', 'String substring(int beginIndex)'),
    M('indexOf', 'method', 'int indexOf(String str)'),
    M('lastIndexOf', 'method', 'int lastIndexOf(String str)'),
    M('contains', 'method', 'boolean contains(CharSequence s)'),
    M('startsWith', 'method', 'boolean startsWith(String prefix)'),
    M('endsWith', 'method', 'boolean endsWith(String suffix)'),
    M('equals', 'method', 'boolean equals(Object obj)'),
    M('equalsIgnoreCase', 'method', 'boolean equalsIgnoreCase(String s)'),
    M('toUpperCase', 'method', 'String toUpperCase()'),
    M('toLowerCase', 'method', 'String toLowerCase()'),
    M('trim', 'method', 'String trim()'),
    M('strip', 'method', 'String strip()'),
    M('replace', 'method', 'String replace(CharSequence target, CharSequence replacement)'),
    M('split', 'method', 'String[] split(String regex)'),
    M('toCharArray', 'method', 'char[] toCharArray()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('isBlank', 'method', 'boolean isBlank()'),
    M('compareTo', 'method', 'int compareTo(String s)'),
    M('valueOf', 'method', 'static String valueOf(Object obj)', true),
    M('format', 'method', 'static String format(String format, Object... args)', true),
    M('join', 'method', 'static String join(CharSequence delimiter, CharSequence... elements)', true),
  ],
  StringBuilder: [
    M('append', 'method', 'StringBuilder append(Object obj)'),
    M('toString', 'method', 'String toString()'),
    M('length', 'method', 'int length()'),
    M('charAt', 'method', 'char charAt(int index)'),
    M('reverse', 'method', 'StringBuilder reverse()'),
    M('insert', 'method', 'StringBuilder insert(int offset, Object obj)'),
    M('delete', 'method', 'StringBuilder delete(int start, int end)'),
    M('setLength', 'method', 'void setLength(int newLength)'),
    M('capacity', 'method', 'int capacity()'),
  ],
  StringBuffer: [
    M('append', 'method', 'StringBuffer append(Object obj)'),
    M('toString', 'method', 'String toString()'),
    M('length', 'method', 'int length()'),
    M('charAt', 'method', 'char charAt(int index)'),
    M('reverse', 'method', 'StringBuffer reverse()'),
    M('insert', 'method', 'StringBuffer insert(int offset, Object obj)'),
    M('delete', 'method', 'StringBuffer delete(int start, int end)'),
    M('setLength', 'method', 'void setLength(int newLength)'),
  ],
  System: [
    M('out', 'field', 'PrintStream out', true),
    M('err', 'field', 'PrintStream err', true),
    M('in', 'field', 'InputStream in', true),
    M('currentTimeMillis', 'method', 'static long currentTimeMillis()', true),
    M('nanoTime', 'method', 'static long nanoTime()', true),
    M('exit', 'method', 'static void exit(int status)', true),
    M('getProperty', 'method', 'static String getProperty(String key)', true),
    M('getenv', 'method', 'static String getenv(String name)', true),
    M('arraycopy', 'method', 'static void arraycopy(Object src, int srcPos, Object dest, int destPos, int length)', true),
    M('gc', 'method', 'static void gc()', true),
    M('lineSeparator', 'method', 'static String lineSeparator()', true),
  ],
  Math: [
    M('PI', 'field', 'static double PI', true),
    M('E', 'field', 'static double E', true),
    M('abs', 'method', 'static int abs(int a)', true),
    M('max', 'method', 'static int max(int a, int b)', true),
    M('min', 'method', 'static int min(int a, int b)', true),
    M('sqrt', 'method', 'static double sqrt(double a)', true),
    M('pow', 'method', 'static double pow(double a, double b)', true),
    M('random', 'method', 'static double random()', true),
    M('round', 'method', 'static long round(double a)', true),
    M('floor', 'method', 'static double floor(double a)', true),
    M('ceil', 'method', 'static double ceil(double a)', true),
    M('sin', 'method', 'static double sin(double a)', true),
    M('cos', 'method', 'static double cos(double a)', true),
    M('tan', 'method', 'static double tan(double a)', true),
    M('log', 'method', 'static double log(double a)', true),
    M('exp', 'method', 'static double exp(double a)', true),
  ],
  ArrayList: [
    M('add', 'method', 'boolean add(E e)'),
    M('get', 'method', 'E get(int index)'),
    M('set', 'method', 'E set(int index, E element)'),
    M('remove', 'method', 'E remove(int index)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('contains', 'method', 'boolean contains(Object o)'),
    M('indexOf', 'method', 'int indexOf(Object o)'),
    M('clear', 'method', 'void clear()'),
    M('toArray', 'method', 'Object[] toArray()'),
    M('addAll', 'method', 'boolean addAll(Collection<? extends E> c)'),
    M('iterator', 'method', 'Iterator<E> iterator()'),
    M('sort', 'method', 'void sort(Comparator<? super E> c)'),
  ],
  HashMap: [
    M('put', 'method', 'V put(K key, V value)'),
    M('get', 'method', 'V get(Object key)'),
    M('remove', 'method', 'V remove(Object key)'),
    M('containsKey', 'method', 'boolean containsKey(Object key)'),
    M('containsValue', 'method', 'boolean containsValue(Object value)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('keySet', 'method', 'Set<K> keySet()'),
    M('values', 'method', 'Collection<V> values()'),
    M('entrySet', 'method', 'Set<Map.Entry<K, V>> entrySet()'),
    M('clear', 'method', 'void clear()'),
    M('putAll', 'method', 'void putAll(Map<? extends K, ? extends V> m)'),
    M('getOrDefault', 'method', 'V getOrDefault(Object key, V defaultValue)'),
  ],
  HashSet: [
    M('add', 'method', 'boolean add(E e)'),
    M('remove', 'method', 'boolean remove(Object o)'),
    M('contains', 'method', 'boolean contains(Object o)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('clear', 'method', 'void clear()'),
    M('iterator', 'method', 'Iterator<E> iterator()'),
  ],
  List: [
    M('add', 'method', 'boolean add(E e)'),
    M('get', 'method', 'E get(int index)'),
    M('set', 'method', 'E set(int index, E element)'),
    M('remove', 'method', 'E remove(int index)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('contains', 'method', 'boolean contains(Object o)'),
    M('indexOf', 'method', 'int indexOf(Object o)'),
    M('clear', 'method', 'void clear()'),
    M('toArray', 'method', 'Object[] toArray()'),
    M('addAll', 'method', 'boolean addAll(Collection<? extends E> c)'),
    M('sort', 'method', 'void sort(Comparator<? super E> c)'),
    M('stream', 'method', 'Stream<E> stream()'),
    M('of', 'method', 'static <E> List<E> of(E... elements)', true),
    M('copyOf', 'method', 'static <E> List<E> copyOf(Collection<? extends E> coll)', true),
  ],
  Map: [
    M('put', 'method', 'V put(K key, V value)'),
    M('get', 'method', 'V get(Object key)'),
    M('remove', 'method', 'V remove(Object key)'),
    M('containsKey', 'method', 'boolean containsKey(Object key)'),
    M('containsValue', 'method', 'boolean containsValue(Object value)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('keySet', 'method', 'Set<K> keySet()'),
    M('values', 'method', 'Collection<V> values()'),
    M('entrySet', 'method', 'Set<Map.Entry<K, V>> entrySet()'),
    M('clear', 'method', 'void clear()'),
    M('putAll', 'method', 'void putAll(Map<? extends K, ? extends V> m)'),
    M('getOrDefault', 'method', 'V getOrDefault(Object key, V defaultValue)'),
    M('of', 'method', 'static <K, V> Map<K, V> of(K k1, V v1)', true),
  ],
  Set: [
    M('add', 'method', 'boolean add(E e)'),
    M('remove', 'method', 'boolean remove(Object o)'),
    M('contains', 'method', 'boolean contains(Object o)'),
    M('size', 'method', 'int size()'),
    M('isEmpty', 'method', 'boolean isEmpty()'),
    M('clear', 'method', 'void clear()'),
    M('iterator', 'method', 'Iterator<E> iterator()'),
    M('of', 'method', 'static <E> Set<E> of(E... elements)', true),
  ],
  Integer: [
    M('parseInt', 'method', 'static int parseInt(String s)', true),
    M('valueOf', 'method', 'static Integer valueOf(int i)', true),
    M('toString', 'method', 'static String toString(int i)', true),
    M('compare', 'method', 'static int compare(int x, int y)', true),
    M('MAX_VALUE', 'field', 'static int MAX_VALUE', true),
    M('MIN_VALUE', 'field', 'static int MIN_VALUE', true),
    M('intValue', 'method', 'int intValue()'),
    M('doubleValue', 'method', 'double doubleValue()'),
    M('longValue', 'method', 'long longValue()'),
  ],
  Double: [
    M('parseDouble', 'method', 'static double parseDouble(String s)', true),
    M('valueOf', 'method', 'static Double valueOf(double d)', true),
    M('toString', 'method', 'static String toString(double d)', true),
    M('isNaN', 'method', 'static boolean isNaN(double v)', true),
    M('isInfinite', 'method', 'static boolean isInfinite(double v)', true),
    M('MAX_VALUE', 'field', 'static double MAX_VALUE', true),
    M('MIN_VALUE', 'field', 'static double MIN_VALUE', true),
    M('NaN', 'field', 'static double NaN', true),
    M('POSITIVE_INFINITY', 'field', 'static double POSITIVE_INFINITY', true),
    M('NEGATIVE_INFINITY', 'field', 'static double NEGATIVE_INFINITY', true),
    M('doubleValue', 'method', 'double doubleValue()'),
    M('intValue', 'method', 'int intValue()'),
  ],
  Long: [
    M('parseLong', 'method', 'static long parseLong(String s)', true),
    M('valueOf', 'method', 'static Long valueOf(long l)', true),
    M('toString', 'method', 'static String toString(long l)', true),
    M('MAX_VALUE', 'field', 'static long MAX_VALUE', true),
    M('MIN_VALUE', 'field', 'static long MIN_VALUE', true),
    M('longValue', 'method', 'long longValue()'),
    M('intValue', 'method', 'int intValue()'),
    M('doubleValue', 'method', 'double doubleValue()'),
  ],
  Boolean: [
    M('parseBoolean', 'method', 'static boolean parseBoolean(String s)', true),
    M('valueOf', 'method', 'static Boolean valueOf(boolean b)', true),
    M('TRUE', 'field', 'static Boolean TRUE', true),
    M('FALSE', 'field', 'static Boolean FALSE', true),
    M('booleanValue', 'method', 'boolean booleanValue()'),
  ],
  Character: [
    M('isDigit', 'method', 'static boolean isDigit(char ch)', true),
    M('isLetter', 'method', 'static boolean isLetter(char ch)', true),
    M('isWhitespace', 'method', 'static boolean isWhitespace(char ch)', true),
    M('isUpperCase', 'method', 'static boolean isUpperCase(char ch)', true),
    M('isLowerCase', 'method', 'static boolean isLowerCase(char ch)', true),
    M('toUpperCase', 'method', 'static char toUpperCase(char ch)', true),
    M('toLowerCase', 'method', 'static char toLowerCase(char ch)', true),
    M('digit', 'method', 'static int digit(char ch, int radix)', true),
    M('charValue', 'method', 'char charValue()'),
  ],
  Arrays: [
    M('toString', 'method', 'static String toString(Object[] a)', true),
    M('sort', 'method', 'static void sort(Object[] a)', true),
    M('binarySearch', 'method', 'static int binarySearch(Object[] a, Object key)', true),
    M('copyOf', 'method', 'static Object[] copyOf(Object[] original, int newLength)', true),
    M('asList', 'method', 'static <T> List<T> asList(T... a)', true),
    M('equals', 'method', 'static boolean equals(Object[] a, Object[] b)', true),
    M('fill', 'method', 'static void fill(Object[] a, Object val)', true),
    M('stream', 'method', 'static Stream<T> stream(T[] array)', true),
  ],
  Collections: [
    M('sort', 'method', 'static void sort(List<T> list)', true),
    M('reverse', 'method', 'static void reverse(List<?> list)', true),
    M('shuffle', 'method', 'static void shuffle(List<?> list)', true),
    M('binarySearch', 'method', 'static int binarySearch(List<?> list, Object key)', true),
    M('max', 'method', 'static <T> T max(Collection<? extends T> coll)', true),
    M('min', 'method', 'static <T> T min(Collection<? extends T> coll)', true),
    M('emptyList', 'method', 'static <T> List<T> emptyList()', true),
    M('singletonList', 'method', 'static <T> List<T> singletonList(T o)', true),
    M('unmodifiableList', 'method', 'static <T> List<T> unmodifiableList(List<? extends T> list)', true),
    M('frequency', 'method', 'static int frequency(Collection<?> c, Object o)', true),
  ],
  Scanner: [
    M('next', 'method', 'String next()'),
    M('nextLine', 'method', 'String nextLine()'),
    M('nextInt', 'method', 'int nextInt()'),
    M('nextDouble', 'method', 'double nextDouble()'),
    M('nextLong', 'method', 'long nextLong()'),
    M('nextBoolean', 'method', 'boolean nextBoolean()'),
    M('hasNext', 'method', 'boolean hasNext()'),
    M('hasNextInt', 'method', 'boolean hasNextInt()'),
    M('hasNextLine', 'method', 'boolean hasNextLine()'),
    M('close', 'method', 'void close()'),
    M('useDelimiter', 'method', 'Scanner useDelimiter(String pattern)'),
  ],
  Random: [
    M('nextInt', 'method', 'int nextInt()'),
    M('nextDouble', 'method', 'double nextDouble()'),
    M('nextBoolean', 'method', 'boolean nextBoolean()'),
    M('nextLong', 'method', 'long nextLong()'),
    M('nextFloat', 'method', 'float nextFloat()'),
  ],
  PrintStream: [
    M('println', 'method', 'void println(Object x)'),
    M('print', 'method', 'void print(Object obj)'),
    M('printf', 'method', 'PrintStream printf(String format, Object... args)'),
    M('format', 'method', 'PrintStream format(String format, Object... args)'),
    M('flush', 'method', 'void flush()'),
    M('close', 'method', 'void close()'),
  ],
  Exception: [
    M('getMessage', 'method', 'String getMessage()'),
    M('printStackTrace', 'method', 'void printStackTrace()'),
  ],
  Thread: [
    M('sleep', 'method', 'static void sleep(long millis)', true),
    M('currentThread', 'method', 'static Thread currentThread()', true),
    M('yield', 'method', 'static void yield()', true),
    M('start', 'method', 'void start()'),
    M('run', 'method', 'void run()'),
    M('join', 'method', 'void join()'),
    M('interrupt', 'method', 'void interrupt()'),
    M('isAlive', 'method', 'boolean isAlive()'),
    M('getName', 'method', 'String getName()'),
    M('setName', 'method', 'void setName(String name)'),
    M('getId', 'method', 'long getId()'),
  ],
};

// Primitive types map to their boxed member lists for `intValue`-style
// completion on a variable (e.g. `int n; n.` offers nothing useful —
// primitives have no members — so they resolve to no members at all).
const PRIMITIVE_TYPES = new Set(['int', 'long', 'double', 'float', 'boolean', 'char', 'byte', 'short']);

const KEYWORDS = [
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
  'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
  'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements',
  'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
  'package', 'private', 'protected', 'public', 'return', 'short', 'static',
  'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws',
  'transient', 'try', 'void', 'volatile', 'while', 'var', 'record', 'sealed',
  'permits', 'true', 'false', 'null',
];

// Control-flow keywords that look like method declarations to a regex
// (`if (...) {`) and must never be offered as methods.
const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'else',
  'do', 'try', 'new',
]);

// Strip generics and array markers: `ArrayList<String>` → `ArrayList`,
// `Map<String, Integer>` → `Map`. Returns {base, isArray}.
function baseTypeOf(type) {
  const isArray = /\[\]$/.test(type);
  const base = type.replace(/<[^>]*>/g, '').replace(/\[\]$/, '');
  return { base, isArray };
}

function parseJava(code) {
  const vars = new Map(); // name -> declared type string
  const classes = new Set(Object.keys(MEMBERS));
  const methods = new Set();
  for (const m of code.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm)) {
    classes.add(m[1].split('.').pop());
  }
  for (const m of code.matchAll(/\b(?:class|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    classes.add(m[1]);
  }
  // `var name = new Type(...)` and `var name = "..."`.
  for (const m of code.matchAll(/\bvar\s+([a-z_$][\w$]*)\s*=\s*new\s+([A-Z][\w$]*)/g)) {
    vars.set(m[1], m[2]);
  }
  for (const m of code.matchAll(/\bvar\s+([a-z_$][\w$]*)\s*=\s*"/g)) {
    vars.set(m[1], 'String');
  }
  // Typed declarations: `Type name` before =, ;, , or ) — fields, locals,
  // params, for-loop variables. First declaration wins.
  for (const m of code.matchAll(/(?:^|[\s{;(,])((?:[A-Z][\w$]*(?:<[^;{}()=]*>)?(?:\[\])?)|int|long|double|float|boolean|char|byte|short)\s+([a-z_$][\w$]*)\s*(?=[=;,\)])/g)) {
    if (!vars.has(m[2])) vars.set(m[2], m[1]);
  }
  // Method declarations: `name(...) {`, excluding control flow,
  // constructors (name is a class) and known class names.
  for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*\{/g)) {
    const name = m[1];
    if (!CONTROL_KEYWORDS.has(name) && !classes.has(name) && !MEMBERS[name]) methods.add(name);
  }
  return { vars, classes, methods };
}

// Instance members of a type: its table (non-static) plus Object's,
// unless the type itself is Object. Arrays get `length` + Object.
function instanceMembers(type) {
  const { base, isArray } = baseTypeOf(type);
  if (isArray) return [M('length', 'field', 'int length'), ...OBJECT_MEMBERS];
  if (base === 'Object') return OBJECT_MEMBERS;
  const table = MEMBERS[base];
  if (!table) return [];
  const own = table.filter((e) => !e.static);
  const seen = new Set(own.map((e) => e.name));
  const inherited = OBJECT_MEMBERS.filter((e) => !seen.has(e.name));
  return [...own, ...inherited];
}

function staticMembers(className) {
  const table = MEMBERS[className];
  if (!table) return [];
  return table.filter((e) => e.static);
}

function stripStatic(entries) {
  return entries.map(({ name, type, description }) => ({ name, type, description }));
}

function filterByPrefix(entries, prefix, cap = 50) {
  const p = (prefix || '').toLowerCase();
  const out = [];
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.name)) continue;
    if (p && !e.name.toLowerCase().startsWith(p)) continue;
    seen.add(e.name);
    out.push(e);
    if (out.length >= cap) break;
  }
  return out;
}

// Completions at (line, column) — line 1-based, column 0-based chars
// before the cursor on that line. Returns [{name, type, description}],
// capped at 50; [] when nothing can be offered. Never throws.
export function completeJava(code, line, column) {
  if (typeof code !== 'string' || !Number.isInteger(line) || !Number.isInteger(column)) return [];
  const lines = code.split('\n');
  if (line < 1 || line > lines.length || column < 0 || column > lines[line - 1].length) return [];
  const before = lines[line - 1].slice(0, column);
  const { vars, classes, methods } = parseJava(code);

  // String literal receiver: `"hello".`
  const strMatch = before.match(/"(?:[^"\\]|\\.)*"\s*\.\s*([A-Za-z_$][\w$]*)?$/);
  if (strMatch) return stripStatic(filterByPrefix(instanceMembers('String'), strMatch[1] || ''));

  // Member completion: `receiver.` or `receiver.partial`.
  const dotMatch = before.match(/([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)?$/);
  if (dotMatch && (before.endsWith('.') || /[A-Za-z_$][\w$]*\s*\.\s*[A-Za-z_$][\w$]*$/.test(before))) {
    const receiver = dotMatch[1];
    const partial = dotMatch[2] || '';
    if (receiver === 'this') {
      const own = [...methods].map((name) => M(name, 'method', `${name}()`));
      return stripStatic(filterByPrefix([...own, ...OBJECT_MEMBERS], partial));
    }
    if (vars.has(receiver)) {
      const type = vars.get(receiver);
      if (PRIMITIVE_TYPES.has(baseTypeOf(type).base)) return [];
      return stripStatic(filterByPrefix(instanceMembers(type), partial));
    }
    if (MEMBERS[receiver]) return stripStatic(filterByPrefix(staticMembers(receiver), partial));
    if (classes.has(receiver)) return []; // known class, no member table
    return []; // unknown receiver — nothing honest to offer
  }

  // Bare prefix: declared names + class names + own methods + keywords.
  const bareMatch = before.match(/([A-Za-z_$][\w$]*)$/);
  if (bareMatch) {
    const candidates = [
      ...[...vars.keys()].map((name) => M(name, 'variable', vars.get(name))),
      ...[...classes].map((name) => M(name, 'class', name)),
      ...[...methods].map((name) => M(name, 'method', `${name}()`)),
      ...KEYWORDS.map((name) => M(name, 'keyword', name)),
    ];
    return stripStatic(filterByPrefix(candidates, bareMatch[1]));
  }
  return [];
}
