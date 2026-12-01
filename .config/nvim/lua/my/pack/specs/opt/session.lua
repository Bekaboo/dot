---@type my.pack.spec
return {
  src = 'module://my.plugin.session',
  data = {
    enabled = not vim.g.vscode,
    events = 'BufRead',
    cmds = {
      'SessionLoad',
      'SessionSave',
      'SessionRemove',
      'SessionSelect',
      'Mkssession',
      'Restart',
    },
    keys = {
      {
        lhs = 'ZR',
        opts = { desc = 'Restart nvim and restore current session' },
      },
      {
        lhs = '<Leader>w',
        opts = { desc = 'Load session (workspace) interactively' },
      },
      {
        lhs = '<Leader>W',
        opts = { desc = 'Load session (workspace) for cwd' },
      },
    },
    postload = function()
      local session = require('my.plugin.session')

      session.setup({
        autoload = { enabled = false },
        autoremove = { enabled = false },
        -- Save a copy of session file under cwd s.t. tmux-resurrect can find
        -- it and restore nvim session
        copy = { enabled = true },
      })

      vim.keymap.set(
        'n',
        '<Leader>w',
        session.select,
        { desc = 'Load session (workspace) interactively' }
      )

      vim.keymap.set(
        'n',
        '<Leader>W',
        session.load,
        { desc = 'Load session (workspace) for cwd' }
      )

      -- Like the built-in `ZR`, but restart with `:Restart`, which saves the
      -- session first so files opened after startup are kept. A `[count]`
      -- still restarts without restoring the session, as `:Restart` has no
      -- bang to express that.
      vim.keymap.set('n', 'ZR', function()
        local count = vim.v.count
        if count >= 1 and count <= 8 then
          vim.cmd.restart({
            bang = true,
            args = { '+qall' },
          })
        elseif count == 9 then
          vim.cmd.restart({
            bang = true,
            args = { '+qall!' },
          })
        else
          session.restart()
        end
      end, { desc = 'Restart nvim and restore current session' })
    end,
  },
}
