# 🧹 Clean Code & Backend Refactoring Skill Reference

> Sources: ryanmcdermott/clean-code-javascript (94.5k★), jasontaylordev/CleanArchitecture (20.3k★), Sairyss/domain-driven-hexagon (14.7k★), Electron Performance Docs

---

## 1. Variables
- Use meaningful and pronounceable variable names
- Use the same vocabulary for the same type of variable
- Use searchable names (avoid magic numbers/strings)
- Use explanatory variables (destructure meaningfully)
- Avoid mental mapping (explicit > implicit)
- Don't add unneeded context
- Use default parameters instead of short-circuiting

## 2. Functions
- Function arguments: 2 or fewer ideally (use object destructuring)
- Functions should do ONE thing
- Function names should say what they do
- Functions should only be one level of abstraction
- Remove duplicate code
- Don't use flags as function parameters
- Avoid side effects

## 3. Objects and Data Structures
- Use getters and setters
- Prefer composition over inheritance
- Avoid trainwrecks (obj.getA().getB().getC())

## 4. Classes & SOLID
- SRP: One reason to change
- OCP: Open for extension, closed for modification
- LSP: Subtypes must be substitutable
- ISP: Many specific interfaces > one general
- DIP: Depend on abstractions, not concretions

## 5. Concurrency
- Limit concurrent operations (semaphores, p-limit)
- Always clean up timers and listeners
- Use AbortController/AbortSignal for cancellation
- Avoid shared mutable state

## 6. Error Handling
- Don't swallow errors silently
- Separate error handling from business logic
- Fail fast — validate at boundaries
- Provide context in error messages

## 7. Database
- Repository pattern for data access
- Transactions for related operations
- Migrations for schema versioning
- Don't expose raw DB handles
- Cap table sizes, prune old data

## 8. Electron-Specific
- Keep main process lightweight
- Clean up on 'before-quit'
- Don't block the main process
- Validate all IPC inputs (treat renderer as untrusted)

## 9. Code Organization
- Group by feature, not by type
- Keep files under 200 lines
- Use interfaces for DI
- Separate configuration from code

## 10. Security
- Validate all paths (prevent traversal)
- Sanitize all user inputs
- Block dangerous shell patterns
- Use argv form for exec (never shell:true)
- Use allowlists, not blocklists
